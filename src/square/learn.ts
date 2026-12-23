// Call it: a guess before, the result after. Shows whose guesses to trust, and which lessons stopped being true.
import { stamp, type Board } from '../../site-kit/shape.ts';
import type { Row } from '../core/db.ts';
import { id, num, oneOf, sha, str, UserError } from '../core/util.ts';
import type { Contender } from '../settings.ts';
import { numbersIn } from './numbers.ts';
import type { Parts } from './parts.ts';
import { noRecall } from './scrub.ts';

const DAY = 86_400_000;
const CLOSE = 1.5; // within one and a half times counts as a good guess
const UNITS = ['views', 'sign-ups', 'likes', 'replies', 'days', 'dollars', 'hours', 'date', 'other'] as const;
/** Who is guessing. `actor` never comes from a name anyone can choose: owner, writer, or conn:<connection>. */
export interface By { actor: string; name: string }
export const OWNER: By = { actor: 'owner', name: 'You' };
export const WRITER: By = { actor: 'writer', name: 'The writer' };
export const byCaller = (c: { connectionId: string; name: string }): By => ({ actor: `conn:${c.connectionId}`, name: c.name });
const SETTLED = 60;
/** Two models of one family are one name on the board: "Opus 5.6" guesses as Opus, so its record lives on in the next one. */
export const family = (name: string) => name.replace(/[\s-]+v?\d[\d.]*(?=\s|$)/i, '').trim() || name;
/** A guess at a day is kept as the number of days since 1970, so that two of them can be compared like any other. */
const dayOf = (v: number) => new Date(v * DAY).toISOString().slice(0, 10);
function valued(unit: string, v: unknown, field: string): number {
  if (unit !== 'date') return num(v, field, 0, 1e12);
  const t = str(v, field, 10), ms = /^20\d\d-\d\d-\d\d$/.test(t) ? Date.parse(`${t}T00:00:00Z`) : NaN;
  if (Number.isNaN(ms) || dayOf(ms / DAY) !== t) throw new UserError(`${field} must be a day, like 2027-01-31.`);
  return ms / DAY;
}
/** One market, not the page of many. */
function market(v: unknown): string | null {
  const t = str(v, 'The market', 300, { optional: true });
  if (!t) return null;
  if (!marketOf(t)) throw new UserError('Open the one market that asks the same on polymarket.com, and copy its address. The page of a whole event has several markets on it.');
  return t;
}
function marketOf(url: string): { slug: string; url: string } | null {
  const u = URL.canParse(url) ? new URL(url) : null, p = u?.pathname.split('/').filter(Boolean) ?? [], slug = p[0] === 'event' ? p[2] : p[0] === 'market' ? p[1] : undefined;
  return u?.protocol === 'https:' && /^(www\.)?polymarket\.com$/.test(u.hostname) && slug && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(slug) ? { slug, url: `https://polymarket.com/${p.join('/')}` } : null;
}

/** How many times off a guess was: 1 is perfect, 3 means three times too high or too low. */
export const timesOff = (guess: number, result: number) => (Math.max(guess, result) + 1) / (Math.min(guess, result) + 1);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export class Learn {
  private readonly d: Parts;
  constructor(d: Parts) {
    this.d = d;
    d.hub.onHelper('guess', (ref, out, error) => {
      if (error) return;
      const [cid, name] = ref.split('|') as [string, string];
      this.guess(cid, { actor: `model:${name.toLowerCase()}`, name }, out?.day, String(out?.because ?? '').slice(0, 400));
    });
  }

  private view(c: Row): Row {
    const asked = c.unit === 'date' ? this.d.settings.get('contenders').map((x) => family(x.name)).filter((n, i, all) => all.indexOf(n) === i).map((name) => ({ name, ...this.d.hub.how(`${c.id}|${name}`) })) : [];
    return { ...c, shown: !!c.shown, asked, guesses: this.d.db.all('SELECT actor, who, value, because, at, stale FROM guesses WHERE call_id = ? ORDER BY at, rowid', c.id).map(({ actor, ...g }) => ({ ...g, stale: !!g.stale, mine: actor === OWNER.actor })) };
  }
  /** Everything still open, always. Settled ones, the newest first, up to `limit`. */
  calls(limit = SETTLED): Row[] {
    const some = (where: string, max: number) => this.d.db.all(`SELECT * FROM calls WHERE ${where} ORDER BY CASE status WHEN 'due' THEN 0 WHEN 'open' THEN 1 ELSE 2 END, COALESCE(closed_at, closes_at) DESC LIMIT ?`, max);
    return [...some(`status IN ('due','open') OR (status = 'draft' AND (ref IS NULL OR ref NOT LIKE 'piece:%'))`, -1), ...some(`status = 'closed'`, limit)].map((c) => this.view(c));
  }
  closedTotal(): number {
    return this.d.db.get(`SELECT COUNT(*) n FROM calls WHERE status = 'closed'`)!.n;
  }
  callFor(pieceId: string): Row | null {
    const c = this.d.db.get(`SELECT * FROM calls WHERE ref = ? AND status != 'void'`, `piece:${pieceId}`);
    return c ? this.view(c) : null;
  }
  /** A new call. A draft call takes guesses; once it starts, every guess is locked. */
  create(o: { what: unknown; unit: unknown; closesAt: unknown; family?: unknown; mine?: unknown; because?: unknown; shown?: unknown; market?: unknown }, by: By = OWNER): Row {
    // All of it is checked before any of it is kept.
    const cid = id('call'), closes = num(o.closesAt, 'The day it is settled', Date.now() + 60_000, Date.now() + 730 * DAY), what = str(o.what, 'What you are calling', 200), unit = oneOf(o.unit, 'What it counts', UNITS), family = str(o.family, 'Kind', 60, { optional: true }) || 'other', because = str(o.because, 'Why', 400, { optional: true });
    const mine = o.mine === undefined || o.mine === '' || o.mine === null ? null : valued(unit, o.mine, 'Your guess'), shown = +(o.shown === true && unit === 'date'), at = unit === 'date' ? market(o.market) : null;
    this.d.db.tx(() => {
      this.d.db.run(`INSERT INTO calls(id, what, unit, family, closes_at, status, shown, market, created_at) VALUES(?,?,?,?,?,'open',?,?,?)`, cid, what, unit, family, closes, shown, at, Date.now());
      if (mine !== null) this.put(cid, by, mine, because);
    });
    this.d.bus.emit('learn');
    return this.view(this.d.db.get('SELECT * FROM calls WHERE id = ?', cid)!);
  }
  openPieceCall(pid: string, title: string, kind: string): void {
    const ref = `piece:${pid}`;
    if (this.d.db.get('SELECT 1 x FROM calls WHERE ref = ?', ref)) this.d.db.run('UPDATE calls SET what = ? WHERE ref = ? AND status = \'draft\'', title, ref);
    else this.d.db.run(`INSERT INTO calls(id, what, unit, family, ref, closes_at, status, created_at) VALUES(?,?,'views',?,?,0,'draft',?)`, id('call'), title, kind, ref, Date.now());
  }
  /** The post says something else now. Nobody guessed on that: others may guess again, and the owner is asked whether theirs still stands. */
  wordsChanged(pid: string): void {
    const c = this.d.db.get(`SELECT id FROM calls WHERE ref = ? AND status = 'draft'`, `piece:${pid}`);
    if (!c) return;
    this.d.db.run(`DELETE FROM guesses WHERE call_id = ? AND actor != 'owner'`, c.id);
    this.d.db.run('UPDATE guesses SET stale = 1 WHERE call_id = ?', c.id);
    this.d.bus.emit('learn');
  }
  startPieceCall(pid: string): void {
    // A guess on earlier words that was never confirmed is no guess on this post.
    this.d.db.run(`DELETE FROM guesses WHERE stale = 1 AND call_id IN (SELECT id FROM calls WHERE ref = ? AND status = 'draft')`, `piece:${pid}`);
    this.d.db.run(`UPDATE calls SET status = 'open', closes_at = ? WHERE ref = ? AND status = 'draft'`, Date.now() + 2 * DAY, `piece:${pid}`);
  }
  /** A draft in the bin leaves nothing behind, its name included. */
  dropPieceCall(pid: string): void {
    this.d.db.run(`DELETE FROM calls WHERE ref = ? AND status = 'draft'`, `piece:${pid}`);
  }
  private find(callOrRef: string): Row {
    const c = this.d.db.get(`SELECT * FROM calls WHERE id = ? OR (ref = ? AND status != 'void')`, callOrRef, callOrRef);
    if (!c) throw new UserError('That call is not here.', 404);
    return c;
  }
  private put(cid: string, by: By, value: number, because: string): void {
    this.d.db.run('INSERT INTO guesses(call_id, actor, who, value, because, at) VALUES(?,?,?,?,?,?) ON CONFLICT(call_id, actor) DO UPDATE SET who = excluded.who, value = excluded.value, because = excluded.because, at = excluded.at, stale = 0', cid, by.actor, by.name, value, because || null, Date.now());
  }
  guess(callOrRef: string, by: By, value: unknown, because = ''): void {
    const c = this.find(callOrRef), v = valued(c.unit, value, 'The guess'), why = str(because, 'Why', 400, { optional: true });
    if (by.actor !== OWNER.actor) noRecall(this.d, why, this.d.bank.projects().map((p) => p.key), by.actor.startsWith('conn:'));
    const had = this.d.db.get('SELECT 1 x FROM guesses WHERE call_id = ? AND actor = ?', c.id, by.actor);
    // The day itself decides, not the clock job that marks it later.
    if (c.status === 'closed' || c.status === 'due' || c.status === 'void' || (c.status === 'open' && c.closes_at <= Date.now())) throw new UserError('That call is settled. Guesses are closed.', 409);
    // Open for a post means it is already up: numbers may be visible, so nobody can guess any more.
    if (c.status === 'open' && (had || c.ref)) throw new UserError('That guess is locked.', 409);
    this.put(c.id, by, v, why);
    this.d.bus.emit('learn');
  }

  /** A number from outside: views of a post, followers, and so on. The bot or the owner reports it. */
  measure(o: { piece?: string | null; name: unknown; value: unknown; at?: unknown; source: string }): void {
    const { db, bus } = this.d;
    const name = oneOf(o.name, 'Number', ['views', 'likes', 'replies', 'reposts', 'followers', 'verified_followers', 'home_views', 'subscribers'] as const);
    const at = o.at === undefined ? Date.now() : num(o.at, 'Time', Date.now() - 400 * DAY, Date.now() + 10 * 60_000), piece = o.piece ?? null;
    if (piece && !db.get('SELECT 1 x FROM pieces WHERE id = ?', piece)) throw new UserError('That post is not known here.', 404);
    if (!piece && ['views', 'likes', 'replies', 'reposts'].includes(name)) throw new UserError(`${name} belongs to a post. Say which one.`);
    db.run('INSERT INTO measures(piece, name, value, at, source) VALUES(?,?,?,?,?)', piece, name, num(o.value, 'The number', 0, 1e12), at, o.source.slice(0, 60));
    if (piece && name === 'views') this.settleDue();
    bus.emit('learn');
    bus.emit('share');
  }
  /** Closes calls whose time has come, using a reading from around the deadline. A number from weeks later says nothing about two days, so without one the call waits and says so. */
  settleDue(now = Date.now()): void {
    const { db } = this.d;
    for (const c of db.all(`SELECT * FROM calls WHERE status IN ('open','due') AND closes_at <= ?`, now)) {
      const pid = c.ref?.startsWith('piece:') ? c.ref.slice(6) : null;
      const m = pid ? db.get(`SELECT value FROM measures WHERE piece = ? AND name = 'views' AND at BETWEEN ? AND ? ORDER BY ABS(at - ?) LIMIT 1`, pid, c.closes_at - 6 * 3_600_000, c.closes_at + DAY, c.closes_at) : null;
      if (m) this.close(c.id, m.value);
      else if (c.status === 'open') {
        db.run(`UPDATE calls SET status = 'due' WHERE id = ?`, c.id);
        this.d.bus.emit('learn');
      }
    }
  }
  close(callId: string, result: unknown): Row {
    const c = this.find(callId);
    if (c.status === 'closed') throw new UserError('That call is already settled.', 409);
    if (c.status === 'draft') throw new UserError('Post it first.', 409);
    const v = valued(c.unit, result, 'The result');
    // A day that has not come yet is a guess.
    if (c.unit === 'date' && v * DAY > Date.now() + DAY) throw new UserError('That day is still to come.', 409);
    this.d.db.run(`UPDATE calls SET status = 'closed', result = ?, closed_at = ? WHERE id = ?`, v, Date.now(), c.id);
    this.d.bus.emit('learn');
    return this.view(this.d.db.get('SELECT * FROM calls WHERE id = ?', c.id)!);
  }

  /** Nobody counted in time and nobody ever will. Only a call that is due can be let go, so a bad guess cannot be hidden early. */
  letGo(callId: string): void {
    if (!this.d.db.run(`UPDATE calls SET status = 'void' WHERE id = ? AND status = 'due'`, callId).changes) throw new UserError('Only a call that is past its day can be let go.', 409);
    this.d.bus.emit('learn');
    this.d.bus.emit('share');
  }

  /** Whose guesses to trust. The count is always shown; under five results it says so. */
  scores(): { who: string; mine: boolean; n: number; timesOff: number; good: number }[] {
    const by = new Map<string, { who: string; xs: number[] }>();
    for (const g of this.d.db.all(`SELECT g.actor, g.who, g.value, c.result, k.revoked FROM guesses g JOIN calls c ON c.id = g.call_id LEFT JOIN connections k ON g.actor = 'conn:' || k.id WHERE c.status = 'closed' AND c.unit != 'date' ORDER BY g.at`)) {
      const had = by.get(g.actor) ?? { who: '', xs: [] };
      by.set(g.actor, { who: g.revoked ? `${g.who} (switched off)` : g.who, xs: [...had.xs, timesOff(g.value, g.result)] });
    }
    return [...by].map(([actor, { who, xs }]) => ({ who, mine: actor === OWNER.actor, n: xs.length, timesOff: Math.round(median(xs) * 10) / 10, good: xs.filter((x) => x <= CLOSE).length })).sort((a, b) => a.timesOff - b.timesOff || b.n - a.n);
  }
  // ---- Beat the Market: when will it come out? ----
  /** Days between the guess and the day it happened: the middle one of all, and of how many. `shown`: only what stands on the website. */
  dayScores(shown = false): { who: string; mine: boolean; n: number; off: number }[] {
    const by = new Map<string, { who: string; xs: number[] }>();
    for (const g of this.d.db.all(`SELECT g.actor, g.who, g.value, c.result FROM guesses g JOIN calls c ON c.id = g.call_id WHERE c.status = 'closed' AND c.unit = 'date' ${shown ? 'AND c.shown = 1' : ''} ORDER BY g.at, g.rowid`)) by.set(g.actor, { who: g.who, xs: [...(by.get(g.actor)?.xs ?? []), Math.abs(g.value - g.result)] });
    return [...by].map(([actor, { who, xs }]) => ({ who, mine: actor === OWNER.actor, n: xs.length, off: Math.round(median(xs) * 10) / 10 })).sort((a, b) => a.off - b.off || b.n - a.n);
  }
  /** Every model the owner chose says when it will be, one after the other, each without hearing the others. Those that said so already keep what they said. */
  async askModels(callId: string): Promise<{ asked: string[] }> {
    const c = this.find(callId), all = this.d.settings.get('contenders'), said = new Set(this.d.db.all('SELECT actor FROM guesses WHERE call_id = ?', c.id).map((g) => g.actor)), names = new Set<string>(), asked: string[] = [];
    if (c.unit !== 'date') throw new UserError('Models guess at days only.', 409);
    if (!all.length) throw new UserError('Choose your models first.', 409);
    const open = () => {
      const now = this.d.db.get('SELECT status, closes_at FROM calls WHERE id = ?', c.id);
      if (now?.status !== 'open' || now.closes_at <= Date.now()) throw new UserError('That call is settled. Guesses are closed.', 409);
    };
    open();
    for (const m of all) {
      const name = family(m.name), ref = `${c.id}|${name}`;
      if (names.has(name) || said.has(`model:${name.toLowerCase()}`) || this.d.hub.how(ref)?.status === 'running') continue;
      names.add(name);
      await this.d.hub.helper({
        purpose: 'guess', ref, title: `A guess by ${name}`, use: { agent: m.agent, model: m.model }, still: open,
        schema: { type: 'object', additionalProperties: false, required: ['day', 'because'], properties: { day: { type: 'string', description: 'The day, as YYYY-MM-DD.' }, because: { type: 'string', description: 'Why, in one short sentence for the public. At most 140 characters.' } } },
        prompt: `Say on which day this will happen. It is a public game: the owner and other models guess as well, nobody sees the others' guesses, and the one who is the fewest days off wins. Your guess is locked once you hand it in.

What: ${this.d.bank.redact(c.what).text}
Today is ${new Date().toISOString().slice(0, 10)}. Guesses close on ${dayOf(Math.floor(c.closes_at / DAY))}, but the day you name may be later.

Answer from what you know, with no tools and no questions. Give one day, the one you would bet on, and one plain sentence of why. Say nothing about companies that you cannot stand behind, and claim no inside knowledge.`,
      });
      asked.push(name);
    }
    if (!asked.length) throw new UserError('All of your models have guessed already.', 409);
    this.d.bus.emit('learn');
    return { asked };
  }
  /** Puts a guess on the board on the website, or takes it off, with the market that asks the same. Nothing leaves by this. */
  show(callId: string, o: { shown?: unknown; market?: unknown }): Row {
    const c = this.find(callId);
    if (c.unit !== 'date') throw new UserError('Only guesses at a day stand on that board.', 409);
    this.d.db.run('UPDATE calls SET shown = ?, market = ? WHERE id = ?', +(o.shown === undefined ? !!c.shown : o.shown === true), o.market === undefined ? c.market : market(o.market), c.id);
    this.d.bus.emit('learn');
    return this.view(this.find(c.id));
  }
  /** The board as it would stand on the website now. */
  board(): { doc: { kind: 'board' } & Pick<Board, 'open' | 'done' | 'scores'>; empty: boolean; stamp: string } {
    const me = this.d.settings.get('ownerName').trim(), who = (g: Row) => (g.actor === OWNER.actor ? me : g.who), rows = this.d.db.all("SELECT * FROM calls WHERE shown = 1 AND unit = 'date' AND status IN ('open','due','closed') ORDER BY COALESCE(closed_at, closes_at) DESC"), of = (c: Row) => this.d.db.all('SELECT * FROM guesses WHERE call_id = ? ORDER BY at', c.id);
    const open = rows.filter((c) => c.status !== 'closed').map((c) => ({ id: c.id, what: c.what, closes: stamp(new Date(c.closes_at)), market: c.market ? marketOf(c.market) : null, guesses: of(c).map((g) => ({ who: who(g), day: dayOf(g.value), because: g.because ?? '', locked: stamp(new Date(g.at)) })) }));
    const done = rows.filter((c) => c.status === 'closed').slice(0, 100).map((c) => ({ id: c.id, what: c.what, day: dayOf(c.result), guesses: of(c).map((g) => ({ who: who(g), day: dayOf(g.value), off: Math.abs(g.value - c.result) })) }));
    const doc = { kind: 'board' as const, open, done, scores: this.dayScores(true).map((s) => ({ who: s.mine ? me : s.who, n: s.n, off: s.off })) };
    return { doc, empty: !rows.length, stamp: sha(JSON.stringify(doc)).slice(0, 16) };
  }
  /** Takes the board to Your website, as it stood on the screen: a model or an agent may have guessed since, with a reason nobody has read. It is seen at a preview the first time. After that a new guess or a result needs only Publish. */
  toSite(seen: unknown): Row {
    const { doc, empty, stamp } = this.board(), had = this.d.site.about('board');
    if (empty && !had) throw new UserError('Put a guess on the board first.', 409);
    if (seen !== stamp) throw new UserError('Somebody guessed since you looked. Read the board once more first: it goes to your website with every reason.', 409);
    if (JSON.stringify(doc).includes('"who":""')) throw new UserError('Say your name in Settings first. On the board it stands beside your guesses, where strangers read it.', 409);
    return this.d.site.put({ id: 'board', title: 'Beat the Market', summary: `${doc.open.length} open, ${doc.done.length} settled`, doc, projects: [], quick: had?.onSite != null });
  }
  /** Does the website show another board than this one? */
  boardChanged(): boolean {
    const had = this.d.db.get("SELECT body FROM site_items WHERE id = 'board'");
    return !!had && JSON.stringify(JSON.parse(had.body).doc) !== JSON.stringify(this.board().doc);
  }

  /** Two results in a row far under the owner's own guess: worth asking whether to stop. */
  stops(): { family: string; last: { what: string; guess: number; result: number }[] }[] {
    const out = [];
    for (const f of this.d.db.all(`SELECT DISTINCT family FROM calls WHERE status = 'closed'`)) {
      const last = this.d.db.all(`SELECT c.what, g.value AS guess, c.result FROM calls c JOIN guesses g ON g.call_id = c.id AND g.actor = 'owner' WHERE c.status = 'closed' AND c.family = ? AND c.unit NOT IN ('days', 'date') ORDER BY c.closed_at DESC LIMIT 2`, f.family);
      if (last.length === 2 && last.every((x) => x.result * 2 < x.guess)) out.push({ family: f.family, last: last as any });
    }
    return out;
  }
  /** What posts that did well had in common. Only simple facts we can count, only with enough posts, and always with the count. */
  patterns(): { text: string; n: number; stillTrue: boolean }[] {
    const rows = this.d.db.all(`SELECT p.kind, p.body, p.title, (SELECT MAX(value) FROM measures m WHERE m.piece = p.id AND m.name = 'views') AS views FROM pieces p WHERE p.status = 'posted'`).filter((r) => r.views !== null).map((r) => {
      const b = JSON.parse(r.body), first = String(b.text ?? '').trim().split('\n')[0] ?? '';
      // "Open with a number" means the number is where the reader starts.
      return { views: r.views as number, video: r.kind === 'video', number: numbersIn(first.split(/\s+/)[0] ?? '').length > 0, short: String(b.text ?? '').length <= 280, question: first.includes('?') };
    });
    if (rows.length < 6) return [];
    const out = [];
    for (const [k, yes] of [['number', 'Posts that open with a number'], ['video', 'Videos'], ['short', 'Posts under 280 characters'], ['question', 'Posts that open with a question']] as const) {
      const a = rows.filter((r) => r[k]).map((r) => r.views), b = rows.filter((r) => !r[k]).map((r) => r.views);
      if (a.length < 3 || b.length < 3) continue;
      const x = median(a), y = median(b);
      // Nothing can be so many times more than nothing, so that is said as it is.
      if (!x || !y) {
        if (x !== y) out.push({ text: `${yes} got ${x ? `${Math.round(x).toLocaleString('en-US')} views, the others none` : `no views, the others ${Math.round(y).toLocaleString('en-US')}`}`, n: rows.length, stillTrue: x > y });
        continue;
      }
      const times = x / y;
      if (times >= 1.3 || times <= 1 / 1.3) out.push({ text: `${yes} got ${times >= 1 ? `${times.toFixed(1)} times` : `${Math.round(times * 100)}% of`} the views of the others`, n: rows.length, stillTrue: times >= 1 });
    }
    return out;
  }
  /** Lines given to the next draft: counted patterns, then lessons the owner settled, from General and the projects the draft is about. What a bot or an agent only suggested is not one. */
  lessons(projects: string[] = []): string[] {
    const from = new Set(['general', ...projects]), settled = (this.d.bank.facts({ kind: 'lesson' }) as any[]).filter((f) => f.status === 'current' && f.level === 'settled' && from.has(f.project)).slice(0, 6).map((f) => String(f.statement));
    return [...this.patterns().map((p) => `${p.text} (${p.n} posts).`), ...settled];
  }

  goals(): { name: string; now: number | null; goal: number; at: number | null }[] {
    const s = this.d.settings.all();
    const latest = (name: string) => this.d.db.get('SELECT value, at FROM measures WHERE piece IS NULL AND name = ? ORDER BY at DESC, id DESC LIMIT 1', name);
    return ([['Verified followers', 'verified_followers', s.followerGoal], ['Home views, last 90 days', 'home_views', s.homeViewGoal]] as const).filter((g) => g[2] > 0).map(([name, key, goal]) => {
      const m = latest(key);
      return { name, now: m?.value ?? null, goal, at: m?.at ?? null };
    });
  }

  /** When a settled fact replaced an old value: which tasks were told an old one, and what still says one. Every older version counts, not only the last. */
  ripple(): Row[] {
    const out: Row[] = [], all = new Map((this.d.bank.facts({ includeOld: true }) as any[]).map((f) => [f.id, f])), says = (f: any) => String(f.value ?? f.statement), same = (a: any, b: any) => says(a).toLowerCase() === says(b).toLowerCase();
    for (const f of all.values()) {
      if (!f.replaces || f.status !== 'current' || f.level !== 'settled' || out.length >= 5 || Date.now() - f.at > 30 * DAY || this.d.marks.get(`ripple:${f.id}`)) continue;
      const chain: any[] = [];
      for (let p = all.get(f.replaces); p && !chain.includes(p) && chain.length < 50; p = all.get(p.replaces)) chain.push(p);
      // What each task heard last decides. One that already has the current value needs nothing.
      const heard = new Map<string, any>(), asked = new Set<string>(), now = new Set(this.d.bank.given(f.id).map((g) => g.threadId));
      for (const p of chain) for (const g of this.d.bank.given(p.id)) if (!now.has(g.threadId)) { if (!heard.has(g.threadId)) heard.set(g.threadId, p); if (!g.first) asked.add(g.threadId); }
      const tasks = [...heard].filter(([, p]) => !same(p, f)).map(([thread, p]) => {
        const t = this.d.db.get('SELECT machine, thread_id, title, status, link FROM tasks WHERE thread_id = ? AND settled = 0', thread);
        // Every task hears all that is settled when it starts. Only one that asked for this, still works, or wrote the old value down has something to correct.
        const wrote = () => p.value && !!this.d.db.get(`SELECT 1 x FROM bank_evidence WHERE source = 'thread' AND role = 'agent' AND ref LIKE ? ESCAPE '\\' AND text LIKE ? ESCAPE '\\'`, `${`${t!.machine}/${t!.thread_id}`.replace(/[\\%_]/g, '\\$&')}#%`, `%${String(p.value).replace(/[\\%_]/g, '\\$&')}%`);
        return t && (asked.has(thread) || !['completed', 'idle'].includes(t.status) || wrote()) && { ...t, told: says(p) };
      }).filter(Boolean) as Row[];
      const olds = [...new Set(chain.filter((p) => p.value && !same(p, f)).map((p) => String(p.value)))], pieces = new Map(olds.flatMap((v) => this.d.share.saying(v).map((x) => [x.id, { ...x, says: v }])));
      if (tasks.length || pieces.size) out.push({ fact: f.id, project: f.project, subject: f.subject, from: olds[0] ?? null, to: f.value ?? f.statement, tasks, pieces: [...pieces.values()] });
    }
    return out;
  }
  async tellTasks(factId: string): Promise<{ told: number; failed: number }> {
    const r = this.ripple().find((x) => x.fact === factId);
    if (!r) throw new UserError('There is nothing left to tell.', 404);
    let told = 0, failed = 0;
    for (const t of r.tasks) {
      await this.d.hub.say(t.machine, t.thread_id, `${r.subject} changed from ${t.told} to ${r.to}. Check what you made in this task for the old value and correct it. If something was promised at the old value on purpose, leave it and say so.`).then(() => {
        told++;
        this.d.bank.told(factId, t.machine, t.thread_id);
      }, () => failed++);
    }
    // Each told task leaves the list by itself. Drafts and posts that still say the old value stay on it until they are changed or let go.
    this.d.bus.emit('learn');
    return { told, failed };
  }
  settleRipple(factId: string): void {
    this.d.marks.set(`ripple:${factId}`, String(Date.now()));
    this.d.bus.emit('learn');
  }
}
