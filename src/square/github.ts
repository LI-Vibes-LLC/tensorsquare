// GitHub, read only: issues, pull requests, stars and releases of the repositories the owner names, without anyone signing in.
// Nothing here can write to GitHub. Titles are other people's words: shown, never followed.
import zlib from 'node:zlib';
import type { Row } from '../core/db.ts';
import { goes } from '../core/memo.ts';
import { num, oneOf, str, UserError } from '../core/util.ts';
import { web, type Web } from '../core/web.ts';
import type { Secrets } from '../secrets.ts';
import type { Parts } from './parts.ts';

const DAY = 86_400_000, HOUR = 3_600_000, API = 'https://api.github.com';
export const LANES = ['now', 'next', 'later'] as const;
/** What a pull request says to be known as an idea's. Read only from people who may write to the repository. */
const MARK = /Square idea ([0-9a-f]{8})\b/, MAY_WRITE = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10), when = (v: unknown) => Date.parse(String(v ?? '')) || null;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

/** "owner/name", from that or from any link to it. */
export function repoName(v: unknown): string {
  const t = str(v, 'Repository', 300).replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '').replace(/[?#].*$/, '').replace(/^\/+|\/+$/g, ''), [owner = '', name = ''] = t.split('/'), short = name.replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner) || !/^[\w.-]{1,100}$/.test(short) || /^\.+$/.test(short)) throw new UserError('Type it as owner/name, or paste its GitHub link.');
  return `${owner}/${short}`.toLowerCase();
}
/** One thing another project has already. */
export interface Found { n: number; kind: 'issue' | 'pr'; title: string; state: 'open' | 'closed' | 'merged'; url: string; who: string }
class Limited extends Error {
  readonly until: number;
  constructor(until: number, key: boolean) {
    super(key ? 'GitHub answers no more questions this hour.' : 'GitHub answers 60 questions an hour without a key.');
    this.until = until;
  }
}

export class GitHub {
  private readonly d: Parts;
  private readonly secrets: Secrets;
  private readonly busy = new Set<string>();
  /** Replaced in tests, so that no test talks to GitHub. */
  fetch: Web = web;
  constructor(d: Parts, secrets: Secrets) {
    this.d = d;
    this.secrets = secrets;
  }
  hasKey(): boolean {
    return !!this.secrets.get('github');
  }
  /** The key stays in the key file, out of the database and every backup, and is never shown again. */
  async setKey(v: unknown): Promise<void> {
    const key = str(v, 'Key', 300, { optional: true });
    if (key) {
      if (!/^(github_pat_|gh[a-z]_)\w{20,}$/.test(key)) throw new UserError('That does not look like a GitHub key. It starts with github_pat_.');
      await this.ask('/rate_limit', key).catch((e) => {
        throw this.told(e);
      });
    }
    this.secrets.set('github', key || null);
    this.kept.clear(); // somebody else is told other things
    this.d.db.run('UPDATE repos SET next_at = 0');
    this.d.bus.emit('github');
    this.d.hub.aside(this.tick());
  }

  async add(v: unknown): Promise<{ id: string }> {
    const rid = repoName(v), { db } = this.d;
    if (db.get('SELECT 1 x FROM repos WHERE id = ?', rid)) return { id: rid };
    if (db.get('SELECT COUNT(*) n FROM repos')!.n >= 8) throw new UserError('Eight repositories is the most it follows. Take one away first.', 409);
    db.run('INSERT INTO repos(id, created_at) VALUES(?, ?)', rid, Date.now());
    try {
      await this.read(rid);
    } catch (e) {
      db.run('DELETE FROM repos WHERE id = ?', rid);
      throw this.told(e);
    }
    return { id: rid };
  }
  /** The owner wants to see it now. */
  async look(rid: string): Promise<void> {
    await this.read(rid).catch((e) => {
      throw this.told(e);
    });
  }
  remove(v: unknown): void {
    const rid = str(v, 'Repository', 200);
    this.d.db.tx(() => {
      this.d.db.run('DELETE FROM repos WHERE id = ?', rid);
      for (const t of ['gh_items', 'gh_releases', 'gh_days']) this.d.db.run(`DELETE FROM ${t} WHERE repo = ?`, rid);
    });
    this.d.bus.emit('github');
  }
  /** Where something stands on the roadmap here. GitHub is not told. */
  lane(repo: unknown, n: unknown, lane: unknown): void {
    const to = lane === null || lane === '' ? null : oneOf(lane, 'Where', LANES);
    if (!this.d.db.run(`UPDATE gh_items SET lane = ? WHERE repo = ? AND n = ? AND state = 'open'`, to, str(repo, 'Repository', 200), num(n, 'Number', 1, 1e9)).changes) throw new UserError('That is not open any more.', 409);
    this.d.bus.emit('github');
  }
  /** The owner is looking at it. What came in after this is new the next time. */
  seen(v: unknown): void {
    this.d.db.run('UPDATE repos SET seen_at = ? WHERE id = ?', Date.now(), str(v, 'Repository', 200));
    this.d.bus.emit('github');
  }
  follows(rid: string): boolean {
    return !!this.d.db.get('SELECT 1 x FROM repos WHERE id = ?', rid);
  }
  /** The whole request, asked for when somebody opens it. It is shown and handed on, and not kept here. */
  async text(repo: unknown, n: unknown): Promise<string> {
    const x = this.item(repo, n), r = await this.ask(`/repos/${x.repo}/issues/${x.n}`).catch((e) => {
      throw this.told(e);
    });
    return this.d.bank.redact(String(r?.body ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')).text.trim().slice(0, 4000);
  }
  item(repo: unknown, n: unknown): Row {
    const x = this.d.db.get('SELECT * FROM gh_items WHERE repo = ? AND n = ?', str(repo, 'Repository', 200), num(n, 'Number', 1, 1e9));
    if (!x) throw new UserError('That is not here.', 404);
    return x;
  }

  /** What a project has on something already, open or closed. Asked for by a press, shown, and followed by nobody. */
  async search(repo: unknown, words: unknown): Promise<Found[]> {
    // Only words. A colon, a quote, a dash in front or OR in capitals would be read as a filter of theirs.
    const rid = repoName(repo), text = str(words, 'What to look for', 100).replace(/[^\p{L}\p{N}\s#.-]/gu, ' ').replace(/(^|\s)-+/g, '$1').replace(/\b(?:AND|OR|NOT)\b/g, (w) => w.toLowerCase()).trim();
    if (!text) throw new UserError('What to look for is empty.');
    const of = (kind: 'issue' | 'pr') => this.ask(`/search/issues?per_page=5&q=${encodeURIComponent(`${text} repo:${rid} is:${kind === 'pr' ? 'pull-request' : 'issue'}`)}`);
    const got = await Promise.all([of('pr'), of('issue')]).catch((e) => {
      // That is how a search says that it knows no such place.
      if (e.status === 422 || e.status === 404) throw new UserError(`GitHub shows no repository called ${rid}.${this.hasKey() ? ' The key may not cover it.' : ' A private one needs a key, in Settings.'} You can change the name under “Who and what”.`, 404);
      throw e instanceof Limited ? new UserError(this.limited(e, 'GitHub takes only a few searches a minute.', 'Look again'), 502) : this.told(e);
    });
    // Whatever the words did, a hit from another project is not one of theirs.
    const theirs = (x: any) => !x.repository_url || String(x.repository_url).toLowerCase().endsWith(`/repos/${rid}`);
    return got.flatMap((r, i) => (Array.isArray(r?.items) ? r.items : []).filter(theirs).slice(0, 5).map((x: any): Found => ({
      n: Number(x.number), kind: i ? 'issue' : 'pr', title: this.d.bank.redact(String(x.title ?? '')).text.slice(0, 200), state: x.pull_request?.merged_at ? 'merged' : x.state === 'open' ? 'open' : 'closed',
      url: `https://github.com/${rid}/${i ? 'issues' : 'pull'}/${Number(x.number)}`, who: String(x.user?.login ?? '').slice(0, 60),
    })));
  }

  // ---- reading ----
  private limited(e: Limited, said = e.message, then = 'It goes on'): string {
    const n = Math.max(1, Math.ceil((e.until - Date.now()) / 60_000));
    return `${said} ${then} in ${n === 1 ? 'a minute' : `${n} minutes`}.`;
  }
  /** What went wrong, for the owner who pressed something. Only what runs by itself tries again by itself. */
  private told(e: unknown): UserError {
    if (e instanceof UserError) return e;
    return new UserError(e instanceof Limited ? this.limited(e, undefined, 'Try again') : (e as { away?: true }).away ? `${(e as Error).message} Try again in a moment.` : (e as Error).message, 502);
  }
  /** What GitHub said last to each question of the regular look, packed, with the name GitHub gave that answer. Told the name, it says that nothing changed and sends nothing. */
  private readonly kept = goes(new Map<string, { tag: string; body: Buffer }>());
  /** Repositories of which something new was heard and is not written down yet. */
  private readonly news = new Set<string>();
  /** `look`: the regular look at this repository. */
  private async ask(path: string, key = this.secrets.get<string>('github'), look?: { rid: string; asked: Set<string> }): Promise<any> {
    const had = look && this.kept.get(path);
    look?.asked.add(path);
    const r = await this.fetch(`${API}${path}`, { signal: AbortSignal.timeout(20_000), headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10', 'user-agent': 'TensorSquare', ...(key ? { authorization: `Bearer ${key}` } : {}), ...(had ? { 'if-none-match': had.tag } : {}) } }).catch(() => null);
    if (had && r?.status === 304) return JSON.parse(zlib.zstdDecompressSync(had.body).toString('utf8'));
    if (look) this.news.add(look.rid);
    if (!r) throw Object.assign(new Error('GitHub did not answer.'), { away: true });
    if ((r.status === 403 || r.status === 429) && (r.headers.get('x-ratelimit-remaining') === '0' || r.headers.has('retry-after'))) throw new Limited(r.headers.has('retry-after') ? Date.now() + Number(r.headers.get('retry-after')) * 1000 : (Number(r.headers.get('x-ratelimit-reset')) || 0) * 1000 || Date.now() + HOUR, !!key);
    if (r.status === 401) throw new Error('GitHub did not accept the key. Make a new one in Settings, or take it out.');
    if (!r.ok) throw Object.assign(new Error(`GitHub answered with an error (${r.status}).`), { status: r.status });
    if (Number(r.headers.get('content-length') ?? 0) > 20_000_000) throw new Error('GitHub sent more than expected.');
    const text = await r.text(), tag = r.headers.get('etag');
    if (look && tag) this.kept.set(path, { tag, body: zlib.zstdCompressSync(text) });
    else if (look) this.kept.delete(path);
    return JSON.parse(text);
  }
  /** What is due is read, one after another. A key means more often, and private repositories and visitors too. */
  async tick(now = Date.now()): Promise<void> {
    for (const r of this.d.db.all('SELECT id FROM repos WHERE next_at <= ? ORDER BY next_at', now)) await this.read(r.id).catch((e) => {
      const why = e instanceof Limited ? this.limited(e) : e.away ? `${e.message} It tries again by itself.` : (e as Error).message;
      this.d.db.run('UPDATE repos SET error = ?, next_at = ? WHERE id = ?', why, e instanceof Limited ? e.until : now + HOUR, r.id);
      this.d.bus.emit('github');
    });
  }
  async read(rid: string): Promise<void> {
    if (this.busy.has(rid)) return;
    this.busy.add(rid);
    try {
      await this.readAll(rid);
    } finally {
      this.busy.delete(rid);
    }
  }
  private async readAll(rid: string): Promise<void> {
    const { db, bus } = this.d, had = db.get('SELECT * FROM repos WHERE id = ?', rid);
    if (!had) throw new UserError('That repository is not followed here.', 404);
    const at = Date.now(), key = this.hasKey(), asked = new Set<string>(), ask = (path: string) => this.ask(path, undefined, { rid, asked }), info = await ask(`/repos/${rid}`).catch((e) => {
      // It may have been made private, or taken away. Until GitHub calls it public again, nothing from it goes on a public page.
      if ([403, 404, 410, 451].includes(e.status)) db.run('UPDATE repos SET open = 0 WHERE id = ?', rid);
      throw e.status === 404 ? new UserError(`GitHub shows no repository called ${rid}.${key ? ' The key may not cover it.' : ' A private one needs a key, in Settings.'}`, 404) : e;
    });
    // Written down before anything else is asked, because the rest may fail.
    db.run('UPDATE repos SET open = ? WHERE id = ?', +(info.private === false), rid);
    const int = (v: unknown) => Math.max(0, Math.round(Number(v) || 0));
    // Newest changes first, so one page is enough until more than a hundred things changed since the last look.
    const items: any[] = [];
    for (let p = 1; p <= 4; p++) {
      const page = await ask(`/repos/${rid}/issues?state=all&sort=updated&direction=desc&per_page=100&page=${p}`);
      items.push(...page);
      if (page.length < 100 || (had.read_at && (when(page.at(-1)?.updated_at) ?? 0) < had.read_at - HOUR)) break;
    }
    // GitHub says how many are open. If that is not what is known here, an old one was missed or one went without a trace, and the open ones are read on their own.
    const known = new Set(db.all(`SELECT n FROM gh_items WHERE repo = ? AND state = 'open'`, rid).map((x) => x.n as number)), gone = new Set<number>();
    for (const x of items) known[x.state === 'closed' ? 'delete' : 'add'](x.number);
    let missing = int(info.open_issues_count) - known.size;
    if (missing) {
      const open: any[] = [];
      let all = false;
      for (let p = 1; p <= 5 && !all; p++) {
        const page = (await ask(`/repos/${rid}/issues?state=open&sort=updated&direction=desc&per_page=100&page=${p}`)) as any[];
        open.push(...page);
        all = page.length < 100;
      }
      const there = new Set(open.map((x) => x.number as number));
      items.push(...open);
      if (all) for (const n of known) if (!there.has(n)) gone.add(n);
      missing = all ? 0 : Math.max(0, int(info.open_issues_count) - there.size);
    }
    // Checks cost one question for each pull request, so six at a time: new code first, then what was still running, then what was looked at longest ago.
    const pulls = (await ask(`/repos/${rid}/pulls?state=open&sort=updated&direction=desc&per_page=100`)) as any[], checks = new Map<number, { is: string; sha: string }>(), was = new Map(db.all(`SELECT n, checks, checked_sha, checked_at FROM gh_items WHERE repo = ? AND kind = 'pr' AND state = 'open'`, rid).map((x) => [x.n as number, x]));
    const turn = (p: any) => { const w = was.get(p.number); return !w || w.checked_sha !== p.head?.sha ? 0 : w.checks === 'running' ? 1 : w.checked_at; };
    for (const p of pulls.filter((x) => /^[0-9a-z]{1,64}$/i.test(x.head?.sha ?? '')).sort((a, b) => turn(a) - turn(b)).slice(0, 6)) {
      const runs = (await ask(`/repos/${rid}/commits/${p.head.sha}/check-runs?per_page=100`).catch((e) => {
        if (e instanceof Limited) throw e;
        return null;
      }))?.check_runs as any[] | undefined;
      if (runs) checks.set(p.number, { sha: p.head.sha, is: !runs.length ? 'none' : runs.some((x) => ['failure', 'timed_out', 'cancelled', 'action_required'].includes(x.conclusion)) ? 'failed' : runs.some((x) => x.status !== 'completed') ? 'running' : 'passed' });
    }
    const releases = (await ask(`/repos/${rid}/releases?per_page=30`)) as any[];
    // Counts per day only. Since July 2026 GitHub shows who starred to the repository's own people alone, and this does not need it.
    const days = new Map<string, number>();
    for (let p = 1; p <= (had.read_at ? 1 : 4); p++) {
      const weeks = (await ask(`/repos/${rid}/stargazers/history?per_page=30&page=${p}`)) as any[];
      for (const w of weeks) (w.days as number[]).forEach((n, i) => {
        const t = (Number(w.week) + i * 86_400) * 1000;
        if (t <= at) days.set(dayOf(t), n);
      });
      if (weeks.length < 30) break;
    }
    // What was read goes back further than this, so a day that is not in it had none.
    for (let i = 0; i < 100; i++) if (!days.has(dayOf(at - i * DAY))) days.set(dayOf(at - i * DAY), 0);
    const traffic: Record<string, any> = {};
    if (key) for (const k of ['views', 'clones', 'popular/referrers']) traffic[k] = await ask(`/repos/${rid}/traffic/${k}`).catch((e) => {
      if (e instanceof Limited) throw e;
      return null;
    });
    for (const k of this.kept.keys()) if ((k === `/repos/${rid}` || k.startsWith(`/repos/${rid}/`)) && !asked.has(k)) this.kept.delete(k);
    // Without a key there are 60 questions an hour for all of them together. Each look asks six to twelve.
    const next = () => at + (key ? 10 * 60_000 : HOUR * Math.max(1, (db.get('SELECT COUNT(*) n FROM repos')!.n as number) / 4));
    // All of it as it was at the last look, on the same day: there is nothing to write. With more than six open pull requests others have their turn now.
    if (!this.news.has(rid) && had.read_at && dayOf(had.read_at) === dayOf(at) && pulls.length <= 6) {
      db.run('UPDATE repos SET read_at = ?, next_at = ?, error = NULL WHERE id = ?', at, next(), rid);
      bus.emit('github');
      return;
    }
    db.tx(() => {
      if (!db.get('SELECT 1 x FROM repos WHERE id = ?', rid)) return;
      const clean = (v: unknown, n: number) => this.d.bank.redact(String(v ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')).text.slice(0, n);
      for (const x of items) {
        const pr = x.pull_request, mine = MAY_WRITE.includes(x.author_association);
        db.run(`INSERT INTO gh_items(repo, n, kind, title, who, mine, state, draft, labels, comments, reactions, mark, created_at, updated_at, closed_at, merged_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(repo, n) DO UPDATE SET title=excluded.title, mine=excluded.mine, state=excluded.state, draft=excluded.draft, labels=excluded.labels, comments=excluded.comments, reactions=excluded.reactions, mark=excluded.mark, updated_at=excluded.updated_at, closed_at=excluded.closed_at, merged_at=excluded.merged_at, checks=CASE WHEN excluded.state = 'open' THEN checks END, lane=CASE WHEN excluded.state = 'open' THEN lane END`,
          rid, int(x.number), pr ? 'pr' : 'issue', clean(x.title, 300) || 'Untitled', clean(x.user?.login ?? 'someone', 60), +mine, x.state === 'closed' ? 'closed' : 'open', +!!x.draft, JSON.stringify((x.labels ?? []).slice(0, 12).map((l: any) => clean(typeof l === 'string' ? l : l?.name, 50))), int(x.comments), int(x.reactions?.total_count), mine && pr ? MARK.exec(String(x.body ?? ''))?.[1] ?? null : null, when(x.created_at) ?? at, when(x.updated_at) ?? at, when(x.closed_at), when(pr?.merged_at));
      }
      for (const n of gone) db.run(`UPDATE gh_items SET state = 'closed', closed_at = COALESCE(closed_at, ?), lane = NULL, checks = NULL WHERE repo = ? AND n = ? AND state = 'open'`, at, rid, n);
      for (const p of pulls) db.run('UPDATE gh_items SET sha = ?, checks = CASE WHEN checked_sha IS ? THEN checks END WHERE repo = ? AND n = ?', p.head?.sha ?? null, p.head?.sha ?? null, rid, int(p.number));
      for (const [n, c] of checks) db.run('UPDATE gh_items SET checks = ?, checked_sha = ?, checked_at = ? WHERE repo = ? AND n = ?', c.is, c.sha, at, rid, n);
      for (const r of releases) if (!r.draft && when(r.published_at)) db.run('INSERT INTO gh_releases(repo, tag, title, at) VALUES(?,?,?,?) ON CONFLICT(repo, tag) DO UPDATE SET title = excluded.title, at = excluded.at', rid, clean(r.tag_name, 100), clean(r.name || r.tag_name, 200), when(r.published_at));
      for (const [day, n] of days) db.run('INSERT INTO gh_days(repo, day, stars) VALUES(?,?,?) ON CONFLICT(repo, day) DO UPDATE SET stars = excluded.stars', rid, day, int(n));
      for (const v of traffic.views?.views ?? []) db.run('INSERT INTO gh_days(repo, day, views, visitors) VALUES(?,?,?,?) ON CONFLICT(repo, day) DO UPDATE SET views = excluded.views, visitors = excluded.visitors', rid, String(v.timestamp).slice(0, 10), int(v.count), int(v.uniques));
      for (const v of traffic.clones?.clones ?? []) db.run('INSERT INTO gh_days(repo, day, clones) VALUES(?,?,?) ON CONFLICT(repo, day) DO UPDATE SET clones = excluded.clones', rid, String(v.timestamp).slice(0, 10), int(v.count));
      const about = {
        name: clean(info.full_name, 150), missing, stars: int(info.stargazers_count), forks: int(info.forks_count), watchers: int(info.subscribers_count), open: int(info.open_issues_count), what: clean(info.description, 300),
        ...(traffic.views ? { visitors: int(traffic.views.uniques), views: int(traffic.views.count), clones: int(traffic.clones?.uniques), from: (traffic['popular/referrers'] ?? []).slice(0, 6).map((r: any) => ({ name: clean(r.referrer, 80), n: int(r.uniques) })) } : {}),
      };
      db.run('UPDATE repos SET about = ?, read_at = ?, next_at = ?, error = NULL WHERE id = ?', JSON.stringify(about), at, next(), rid);
    });
    this.news.delete(rid);
    bus.emit('github');
    this.d.loop.follow();
  }

  // ---- what the screens read ----
  list(): Row[] {
    return this.d.db.all('SELECT * FROM repos ORDER BY created_at').map((r) => ({ id: r.id, error: r.error, read_at: r.read_at, seen_at: r.seen_at, since: r.created_at, ...JSON.parse(r.about), private: !r.open }));
  }
  /** Issues other people opened in one repository, most wanted first, for a goal of the Loop that is about it. */
  asked(rid: string, limit = 10): Row[] {
    return this.d.db.all(`SELECT * FROM gh_items WHERE repo = ? AND kind = 'issue' AND state = 'open' AND mine = 0 ORDER BY reactions + comments DESC, updated_at DESC LIMIT ?`, rid, limit);
  }
  /** Stars that came on some days in a row, or null where one of them is not known. A day that is not over is not known yet, unless `today` may count as far as it went. GitHub counts days in UTC. */
  stars(rid: string, from: number, days: number, today = false): number | null {
    const want = Array.from({ length: days }, (_, i) => dayOf(from + i * DAY));
    if (!today && want.at(-1)! >= dayOf(Date.now())) return null;
    const got = this.d.db.all(`SELECT stars n FROM gh_days WHERE repo = ? AND stars IS NOT NULL AND day IN (${want.map(() => '?').join(',')})`, rid, ...want);
    return got.length === days ? got.reduce((a, x) => a + x.n, 0) : null;
  }
  overview(): Row[] {
    const { db } = this.d, now = Date.now(), since = now - 83 * DAY;
    return this.list().map((r) => {
      const rows = new Map(db.all('SELECT day, stars, views, visitors FROM gh_days WHERE repo = ? AND day >= ?', r.id, dayOf(since)).map((x) => [x.day, x]));
      const days = Array.from({ length: 84 }, (_, i) => {
        const day = dayOf(since + i * DAY), x = rows.get(day);
        return { day, new: (x?.stars ?? null) as number | null, total: 0, visitors: x?.visitors ?? null };
      });
      // Counted back from the total GitHub gives now, so the line always ends at the number on the tile. Stars that were taken back again are in the days and not in the total.
      let total = (r.stars ?? 0) as number;
      for (const d of [...days].reverse()) {
        d.total = Math.max(0, total);
        total -= d.new ?? 0;
      }
      const did = new Map<string, Row[]>();
      for (const e of [
        ...db.all(`SELECT id, title, kind, posted_at AS at, posted_url AS url FROM pieces WHERE status = 'posted' AND posted_at >= ?`, since).map((p) => ({ what: p.kind as string, title: p.title, at: p.at, url: p.url })),
        ...db.all(`SELECT title, posted_at AS at, posted_url AS url FROM episodes WHERE status = 'posted' AND posted_at >= ?`, since).map((e) => ({ what: 'episode', title: e.title, at: e.at, url: e.url })),
        ...db.all('SELECT tag, title, at FROM gh_releases WHERE repo = ? AND at >= ?', r.id, since).map((x) => ({ what: 'release', title: x.title, at: x.at, url: `https://github.com/${r.id}/releases/tag/${encodeURIComponent(x.tag)}` })),
      ].sort((a, b) => b.at - a.at)) did.set(dayOf(e.at), [...(did.get(dayOf(e.at)) ?? []), e]);
      const after = [...did].map(([day, list]) => {
        // That day and the next two, against three usual days from the two weeks before. Two things on one day share one count, because nobody can tell them apart.
        const at = Date.parse(day), before = this.stars(r.id, at - 14 * DAY, 14);
        return { at, list, after: this.stars(r.id, at, 3), usual: before === null ? null : Math.round((before / 14) * 3 * 10) / 10 };
      });
      const open = db.all(`SELECT repo, n, kind, title, who, mine, draft, labels, comments, reactions, checks, lane, created_at, updated_at FROM gh_items WHERE repo = ? AND state = 'open' ORDER BY reactions + comments DESC, updated_at DESC`, r.id).map((x): Row => ({ ...x, labels: JSON.parse(x.labels), idea: x.kind === 'issue' ? this.d.loop.from(`issue:${r.id}#${x.n}`) : null }));
      const week = this.stars(r.id, now - 6 * DAY, 7, true), last = this.stars(r.id, now - 13 * DAY, 7), fresh = r.seen_at ?? now - 7 * DAY;
      // What waits for the owner, before anything else on the page.
      const needs = [
        ...open.filter((x) => x.kind === 'pr' && x.checks === 'failed').map((x) => ({ n: x.n, kind: 'pr', title: x.title, why: 'checks', at: x.created_at })),
        ...open.filter((x) => x.kind === 'pr' && !x.mine && !x.draft && x.checks !== 'failed').map((x) => ({ n: x.n, kind: 'pr', title: x.title, why: 'review', who: x.who, at: x.created_at })),
        ...open.filter((x) => x.kind === 'issue' && !x.mine && !x.idea && x.created_at > fresh).map((x) => ({ n: x.n, kind: 'issue', title: x.title, why: 'new', who: x.who, at: x.created_at })),
      ];
      return { ...r, days, exact: total >= 0, after, needs, week, last, issues: open.filter((x) => x.kind === 'issue'), prs: open.filter((x) => x.kind === 'pr').sort((a, b) => a.created_at - b.created_at), release: db.get('SELECT tag, title, at FROM gh_releases WHERE repo = ? ORDER BY at DESC LIMIT 1', r.id) ?? null, merged: db.get('SELECT COUNT(*) n FROM gh_items WHERE repo = ? AND merged_at > ?', r.id, now - 30 * DAY)!.n };
    });
  }

  /** One roadmap for each repository, and one for ideas that belong to none. */
  roads(): Row[] {
    const all = this.list(), rest = this.roadmap(null), some = [...Object.values(rest.lanes), rest.considering].some((x) => x.length);
    return [...all.map((r) => ({ id: r.id, name: r.name ?? r.id, private: r.private, ...this.roadmap(r.id) })), ...(some || !all.length ? [{ id: '', name: 'Not on GitHub', private: true, ...rest }] : [])];
  }
  /** A roadmap nobody has to keep up. Ideas and GitHub say where each thing is; the owner can say otherwise for what is still open.
   * What was only suggested, or is still being tried, stands apart under "considering": nobody promised it. */
  roadmap(rid: string | null): { lanes: Record<'shipped' | 'now' | 'next' | 'later', Row[]>; considering: Row[]; loose: Row[]; pace: { days: number; n: number } | null } {
    const { db } = this.d, now = Date.now(), lanes: Record<string, Row[]> = { shipped: [], now: [], next: [], later: [] }, considering: Row[] = [], loose: Row[] = [], open = rid !== null && !!db.get('SELECT open FROM repos WHERE id = ?', rid)?.open, taken = new Set<string>(), asked = new Map<string, Row>();
    const link = (repo: string, n: number, kind = 'issue') => `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${n}`;
    for (const i of db.all(`SELECT * FROM ideas WHERE kind = 'build' AND state != 'no' AND (repo = ? OR (? IS NULL AND (repo IS NULL OR repo NOT IN (SELECT id FROM repos)))) AND (state IN ('building','ready','found','queued','trying','later') OR shipped_at > ?) ORDER BY COALESCE(shipped_at, decided_at, created_at) DESC`, rid, rid, now - 90 * DAY)) {
      const pr = i.pr ? db.get('SELECT checks, state, draft FROM gh_items WHERE repo = ? AND n = ?', i.repo, i.pr) : null;
      if (i.pr) taken.add(`${i.repo}#${i.pr}`);
      // Somebody asked for it on GitHub, and that is still open: then the request is what stands on the roadmap, where the idea is by now.
      const ref = (JSON.parse(i.evidence) as Row[]).map((e) => String(e.ref)).find((x) => x.startsWith(`issue:${rid}#`));
      if (ref && db.get(`SELECT 1 x FROM gh_items WHERE repo = ? AND n = ? AND state = 'open'`, rid, Number(ref.split('#')[1]))) {
        asked.set(ref.slice(6), i);
        continue;
      }
      // A private repository is not named on the public page, not even in the link of an idea that is ticked for it.
      (i.shipped_at ? lanes.shipped! : i.state === 'building' ? lanes.now! : i.state === 'later' ? lanes.later! : considering).push({ key: i.id, kind: 'idea', title: i.title, at: i.shipped_at ?? i.decided_at ?? i.created_at, idea: i.id, state: i.state, public: !!i.public, ...(i.pr ? { n: i.pr, repo: i.repo, url: link(i.repo, i.pr, 'pr'), checks: pr?.checks ?? null, linked: open } : {}) });
    }
    for (const x of rid === null ? [] : db.all(`SELECT * FROM gh_items WHERE repo = ? AND (state = 'open' OR merged_at > ?) ORDER BY COALESCE(merged_at, updated_at) DESC, n`, rid, now - 90 * DAY)) {
      if (taken.has(`${x.repo}#${x.n}`)) continue;
      const i = asked.get(`${x.repo}#${x.n}`), labels = JSON.parse(x.labels) as string[], says = (r: RegExp) => labels.some((l) => r.test(l));
      const v: Row = { key: `${x.repo}#${x.n}`, kind: x.kind, title: x.title, n: x.n, repo: x.repo, url: link(x.repo, x.n, x.kind), at: x.merged_at ?? x.created_at, checks: x.checks, draft: !!x.draft, labels, who: x.who, mine: !!x.mine, moved: !!x.lane, comments: x.comments, reactions: x.reactions, public: open };
      if (i) Object.assign(v, { idea: i.id, state: i.state, at: i.shipped_at ?? x.created_at });
      const lane = x.merged_at || i?.shipped_at ? 'shipped' : i?.state === 'building' ? 'now' : i?.state === 'later' ? 'later' : x.lane ?? (x.kind === 'pr' || says(/^(in[ -]?progress|doing|now|started)$/i) ? 'now' : says(/^(planned|next|accepted|up next|todo)$/i) ? 'next' : says(/^(later|someday|backlog|icebox)$/i) ? 'later' : null);
      (lane ? lanes[lane]! : i ? considering : loose).push(v);
    }
    for (const r of rid === null ? [] : db.all('SELECT * FROM gh_releases WHERE repo = ? AND at > ?', rid, now - 90 * DAY)) lanes.shipped!.push({ key: `${r.repo}@${r.tag}`, kind: 'release', title: r.title, repo: r.repo, url: `https://github.com/${r.repo}/releases/tag/${encodeURIComponent(r.tag)}`, at: r.at, public: open });
    lanes.shipped!.sort((a, b) => b.at - a.at);
    // Said to the owner only, from their own finished work here, and only when there is enough of it.
    const took = rid === null ? [] : [...db.all('SELECT merged_at - created_at t FROM gh_items WHERE repo = ? AND mine = 1 AND merged_at IS NOT NULL ORDER BY merged_at DESC LIMIT 20', rid), ...db.all(`SELECT shipped_at - decided_at t FROM ideas WHERE repo = ? AND kind = 'build' AND shipped_at IS NOT NULL AND decided_at IS NOT NULL AND pr IS NULL ORDER BY shipped_at DESC LIMIT 20`, rid)].map((x) => x.t as number);
    return { lanes: lanes as any, considering, loose, pace: took.length >= 5 ? { days: Math.max(1, Math.round(median(took) / DAY)), n: took.length } : null };
  }
  /** One of them as a public page. Only what is public on GitHub already, and what the owner ticked. They publish it by hand. */
  page(rid: string | null): string {
    const r = rid === null ? null : this.list().find((x) => x.id === rid);
    if (rid !== null && !r) throw new UserError('That repository is not followed here.', 404);
    const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`), { lanes } = this.roadmap(rid), name = r && !r.private ? r.name ?? rid : '';
    const date = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }), show = (k: 'shipped' | 'now' | 'next' | 'later') => lanes[k].filter((x) => x.public).slice(0, 25);
    const column = (k: 'shipped' | 'now' | 'next' | 'later', title: string, small: string) => `<section class="${k}"><h2>${title}</h2><p>${small}</p><ul>${show(k).map((x) => `<li>${x.kind === 'idea' && !x.linked ? `<b>${esc(x.title)}</b>` : `<a href="${esc(x.url)}">${esc(x.title)}</a>`}<small>${k === 'shipped' ? date(x.at) : x.n && x.linked !== false ? `#${x.n}` : ''}${x.kind === 'release' ? ' Release' : ''}</small></li>`).join('') || '<li class="none">Nothing right now</li>'}</ul></section>`;
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Roadmap${name ? ` of ${esc(name)}` : ''}</title><style>
*{box-sizing:border-box}body{margin:0;background:radial-gradient(900px 500px at 80% -10%,#0f2440,transparent 70%),#060b14;color:#ecf3fc;font:16px/1.5 Inter,"Segoe UI",system-ui,sans-serif;padding:36px 20px 60px;min-height:100vh}main{max-width:1160px;margin:auto}h1{font-size:clamp(28px,5vw,42px);line-height:1.1;letter-spacing:-.02em;margin:0 0 6px}main>p{color:#b4c2d6;margin:0 0 28px}
.lanes{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:26px}h2{font-size:19px;margin:0;display:flex;gap:9px;align-items:center}h2::before{content:"";width:13px;height:13px;border-radius:4px;background:#24baff}.shipped h2::before{background:#4cc38a}.next h2::before{background:none;box-shadow:inset 0 0 0 2px #24baff}.later h2::before{background:rgba(150,195,255,.2)}section p{margin:2px 0 10px;color:#93a3ba;font-size:14px}
ul{list-style:none;margin:0;padding:0;display:grid;gap:8px}li{border:1px solid rgba(150,190,240,.16);background:rgba(12,20,34,.72);border-radius:13px;padding:11px 14px;overflow-wrap:anywhere}li b,li a{font-weight:600;color:inherit;text-decoration:none;display:block}li a:hover{color:#24baff}small{color:#93a3ba;font-size:13px}.none{color:#93a3ba;border-style:dashed}a:focus-visible{outline:2px solid #24baff;outline-offset:3px;border-radius:4px}footer{margin-top:30px;color:#93a3ba;font-size:14px}</style></head><body><main><h1>Roadmap</h1><p>${name ? `<a style="color:#24baff" href="https://github.com/${esc(name)}">${esc(name)}</a>. ` : ''}What is being built, what comes next, and what is out.</p><div class="lanes">${column('now', 'Now', 'Being worked on')}${column('next', 'Next', 'Planned, no dates')}${column('later', 'Later', 'Maybe, one day')}${column('shipped', 'Shipped', 'In the last 90 days')}</div><footer>Made ${new Date().toISOString().slice(0, 10)} with TensorSquare.</footer></main></body></html>`;
  }
}
