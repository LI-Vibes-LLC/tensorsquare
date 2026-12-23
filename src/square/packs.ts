// Feedback for an app the owner uses and did not make: up to three small ideas, each shown as it is and as it could be, in one silent video.
// The Square looks for what is there already and says what is missing. It never writes to GitHub and never posts: a stranger's maintainers get this from a person.
import type { Row } from '../core/db.ts';
import { id, num, oneOf, str, UserError } from '../core/util.ts';
// @ts-expect-error: plain JavaScript with no type declarations, on purpose. It draws the video in the browser, and its limits are counted here too.
import { BOX, faults } from '../../web/stage.js';
import { repoName, type Found } from './github.ts';
import { bare } from './tests.ts';
import type { Parts } from './parts.ts';
import { recalled } from './scrub.ts';

export const PILLS = ['', 'Today', 'Settings'] as const, PRESSES = ['click', 'double', 'right', 'move'] as const, CAME = ['', 'agreed', 'building', 'shipped', 'no'] as const;
/** A maintainer looks at three small things in one go. A fourth makes it a list. */
export const IDEAS = 3;
const BEATS = 5, SIDES = ['shot', 'to'] as const;
/** x and y are parts of the picture, 0 to 1, so they fit whatever size it is drawn at. */
export interface Beat { /** Which scene it is, wherever it stands by now. */ id: string; pill: (typeof PILLS)[number]; say: string; secs: number; shot: string | null; to: string | null; do: (typeof PRESSES)[number]; x: number | null; y: number | null; /** Close to the press. Otherwise all of the picture, so that what it does is seen wherever it shows. */ near: boolean }
export interface Idea {
  id: string; bug: boolean; name: string; title: [string, string]; line: string; refs: string[]; history: string;
  /** What the owner did before asking for somebody's time: tried to show that it is not so, and looked for it. */
  sure: boolean; looked: { words: string; at: number; hits: Found[]; none: boolean } | null;
  beats: Beat[]; came: (typeof CAME)[number]; pr: number | null;
}
const beat = (pill: Beat['pill'], secs: number): Beat => ({ id: id('scene'), pill, say: '', secs, shot: null, to: null, do: 'click', x: null, y: null, near: false });
/** Two stars make words white in the video. Nobody reads them. */
const plain = (s: string) => s.replace(/\*\*/g, '');
const words = (s: string) => plain(s).trim().split(/\s+/).filter(Boolean).length;
/** Is it in the video? */
const drawn = (b: Beat) => !!(b.shot && b.say);
const sentence = (s: string) => s.trim().replace(/\.$/, '');
/** The box on the screen that says so too (web/packs.js). */
const READ = '“I read them. Nobody is building it yet”';
interface Fault { kind: string; idea: number | null; beat: number | null; is: number; may: number }
/** What web/stage.js found, said to a person. `n` is the scene as the form counts it. Where a rule has no line here, something above it says the same. */
const SAYS: Record<string, (f: Fault, n: number) => string> = {
  long: (f) => `The video takes ${f.is.toFixed(1)} seconds. ${f.may} at most, or nobody sees the end. Make some scenes shorter.`,
  quick: (f) => `The video takes ${f.is.toFixed(1)} seconds, too quick for three ideas. Give some scenes more time, until it takes ${f.may}.`,
  large: (f) => `It takes ${f.is.toFixed(1)} seconds in the video. With more than ${f.may} it is not a small thing any more.`,
  order: (_, n) => `Show how it is today first. Move scene ${n} up.`,
  brief: (f, n) => `Scene ${n} is over before its words are read. Give it ${(Math.ceil(f.may * 10) / 10).toFixed(1)} seconds.`,
  pain: (f, n) => `Scene ${n} shows today for ${f.is.toFixed(1)} seconds. ${f.may} at most, because the better way needs the time.`,
  title: (f) => `Its title is ${f.is} words. Nine at most.`,
};
const pictures = (ideas: Idea[]) => new Set(ideas.flatMap((i) => i.beats.flatMap((b) => SIDES.map((s) => b[s]))).filter((f) => f !== null));

export class Packs {
  private readonly d: Parts;
  constructor(d: Parts) {
    this.d = d;
  }

  // ---- what the screen shows ----
  list(): Row[] {
    return this.d.db.all('SELECT * FROM packs ORDER BY posted_at IS NOT NULL, updated_at DESC').map((p) => this.view(p));
  }
  get(pid: string): Row {
    return this.view(this.row(pid));
  }
  private row(pid: string): Row {
    const p = this.d.db.get('SELECT * FROM packs WHERE id = ?', pid);
    if (!p) throw new UserError('That feedback is not here any more.', 404);
    return p;
  }
  private view(p: Row): Row {
    const ideas = JSON.parse(p.ideas) as Idea[];
    const post = this.post(p, ideas), reply = this.reply(p, ideas), unsafe = this.unsafe([p.app, post, reply, ...ideas.flatMap((i) => [i.name, i.title.join(' '), ...i.beats.map((b) => b.say)])]);
    return { ...p, ideas, unsafe, missing: [...unsafe.map((what) => ({ idea: null, what })), ...this.missing(p, ideas)], post, reply };
  }
  /** The same questions as for a post, asked each time: something never to be said, a key, or words that were forgotten. Words that go to GitHub are asked too. */
  private unsafe(all: string[]): string[] {
    // As a reader sees it: a star in the middle of a name does not hide it.
    const { bank, share } = this.d, said = all.map(plain), text = said.join('\n'), never = share.neverSaid(text), out: string[] = [];
    if (never.length) out.push(`It mentions something on your never-say list: ${never.join(', ')}.`);
    if (bank.redact(text).text !== text) out.push('Something in it looks like a key or a password. Take it out.');
    if (recalled(this.d, said, this.everywhere())) out.push('It holds words you asked to forget. Take them out.');
    return out;
  }
  private everywhere(): string[] {
    return [...new Set(['general', ...this.d.bank.projects().map((x) => x.key)])];
  }
  /** What a maintainer would ask first, and what the video needs. The one list: the page, its lights and the door in Share all count this, and nothing goes out before it is empty. `on`: where on the page it is done. */
  private missing(p: Row, ideas: Idea[]): { idea: string | null; what: string; on?: 'look' }[] {
    const out: { idea: string | null; what: string; on?: 'look' }[] = [], say = (idea: Idea | null, what: string, on?: 'look') => out.push({ idea: idea?.id ?? null, what, ...(on ? { on } : {}) });
    if (!ideas.length) say(null, 'Add the first idea.');
    if (/\u2014/.test([p.who, p.intro, p.ask].join())) say(null, 'Take the em dash out of the first or the last line.');
    for (const i of ideas) {
      if (!i.title[0]) say(i, 'Give it a title.');
      if (!i.line) say(i, 'Say it in one line, for the post.');
      if (!i.sure) say(i, 'Try to show that it is not so. Fresh start, newest version.');
      const hits = i.looked?.hits ?? [], open = hits.filter((h) => h.kind === 'pr' && h.state === 'open');
      if (p.repo && !i.looked) say(i, 'Look for it on GitHub first.', 'look');
      else if (p.repo && !i.looked!.none && open.length) say(i, `Somebody may be on it already: ${open.map((h) => `#${h.n}`).join(', ')}. Read that first, then tick ${READ}.`, 'look');
      else if (p.repo && !i.looked!.none && hits.length && !hits.some((h) => i.refs.includes(String(h.n)))) say(i, `Read what was found. Use one as its number, or tick ${READ}.`, 'look');
      if (p.repo && !i.refs.length) say(i, 'It has no number yet. Use the one that is there, or open one yourself.');
      if (!i.beats.some((b) => b.pill === '' && b.shot && b.say)) say(i, 'Show the better way: a picture and a few words.');
      if (!i.beats.some((b) => b.pill === 'Today' && b.shot && b.say)) say(i, 'Show how it is today: a picture and a few words.');
      i.beats.forEach((b, n) => {
        if (words(b.say) > 9) say(i, `“${plain(b.say)}” is ${words(b.say)} words. Nine at most.`);
        // With another one like it that is whole, nothing else says that this one is not in the video.
        if (!drawn(b) && (b.pill === 'Settings' || i.beats.some((x) => x.pill === b.pill && drawn(x)))) say(i, `Scene ${n + 1} has no ${b.shot ? 'words' : 'picture'} yet, so the video leaves it out. Fill it, or take it out.`);
      });
      if (/\u2014/.test([...i.title, i.line, i.history, ...i.beats.map((b) => b.say)].join())) say(i, 'Take the em dash out.');
    }
    if (!ideas.length) return out;
    // The scenes as the video has them, each with its place in the form.
    const seen = ideas.map((i) => i.beats.map((b, n) => ({ ...b, n })).filter(drawn)), half = ideas.some((i, n) => !seen[n]!.length || seen[n]!.length < i.beats.length);
    const found = faults({ app: p.app, shot: BOX, ideas: ideas.map((i, n) => ({ title: i.title.filter(Boolean), refs: i.refs.map((r) => `#${r}`), beats: seen[n]!.map((b) => ({ pill: b.pill || undefined, say: b.say, secs: b.secs, shot: b.shot })) })) }) as Fault[];
    // Until every scene is there, nobody knows whether it is too quick.
    for (const f of found) if (SAYS[f.kind] && !(f.kind === 'quick' && half)) say(f.idea === null ? null : ideas[f.idea]!, SAYS[f.kind]!(f, f.idea === null || f.beat === null ? 0 : seen[f.idea]![f.beat]!.n + 1));
    return out;
  }
  private post(p: Row, ideas: Idea[]): string {
    const lines = ideas.map((i) => sentence(i.line)).filter(Boolean);
    return [p.who && `Hey! ${p.who}`, p.intro, ...lines, p.ask].filter(Boolean).join('\n\n');
  }
  /** Links and proof go under the post, not in it. */
  private reply(p: Row, ideas: Idea[]): string {
    const link = (i: Idea, r: string) => i.looked?.hits.find((h) => h.n === Number(r))?.url ?? `https://github.com/${p.repo}/issues/${r}`;
    return ideas.filter((i) => i.refs.length || i.history).map((i) => [`${i.name || sentence(i.title.join(' '))}: ${p.repo ? i.refs.map((r) => link(i, r)).join(' ') : i.refs.map((r) => `#${r}`).join(' ')}`.replace(/: $/, ':'), i.history].filter(Boolean).join('\n')).join('\n\n');
  }

  // ---- what the owner does ----
  make(b: Record<string, unknown>): Row {
    const app = str(b.app, 'The app', 60), repo = b.repo ? repoName(b.repo) : null, pid = id('pack'), now = Date.now();
    this.d.db.run(`INSERT INTO packs(id, app, repo, who, intro, ask, created_at, updated_at) VALUES(?,?,?,'',?,?,?,?)`, pid, app, repo, `Small things I miss in ${app}:`, 'Can I PR any of these?', now, now);
    this.d.bus.emit('packs');
    return this.get(pid);
  }
  edit(pid: string, b: Record<string, unknown>, rev: unknown): Row {
    const p = this.seen(pid, rev), repo = b.repo ? repoName(b.repo) : null;
    // What was found is about the place it was found in. Another one has to be looked at again.
    const ideas = repo === p.repo ? {} : { ideas: (JSON.parse(p.ideas) as Idea[]).map((i) => ({ ...i, looked: null })) };
    return this.put(pid, { ...ideas, app: str(b.app, 'The app', 60), repo, who: str(b.who, 'Who it is for', 120, { optional: true }), intro: str(b.intro, 'The first line', 200), ask: str(b.ask, 'The last line', 200) });
  }
  add(pid: string, b: Record<string, unknown>, rev: unknown): Row {
    const p = this.seen(pid, rev), all = JSON.parse(p.ideas) as Idea[];
    if (all.length >= IDEAS) throw new UserError('Three is the most. Keep the others for the next one.', 409);
    const line = str(b.line, 'What bothers you', 160);
    return this.put(pid, { ideas: [...all, { id: id('idea'), bug: b.bug === true, name: '', title: ['', ''], line, refs: [], history: '', sure: false, looked: null, beats: [beat('Today', 4.5), beat('', 4.5)], came: '', pr: null } satisfies Idea] });
  }
  /** Everything that is typed for one idea, saved in one go. Its pictures stay where they are. */
  idea(pid: string, iid: unknown, b: Record<string, unknown>, rev: unknown): Row {
    // Everything is checked and written down before a picture goes. A save that is refused takes nothing with it.
    return this.change(this.seen(pid, rev), iid, (i) => {
      const refs = str(b.refs, 'Numbers', 120, { optional: true }).split(/[\s,]+/).filter(Boolean).map((r) => r.replace(/^#/, ''));
      if (refs.length > 4 || refs.some((r) => !/^\d{1,8}$/.test(r))) throw new UserError('Write its numbers like this: #1234, #5678. Four at most.');
      if (!Array.isArray(b.beats) || !b.beats.length || b.beats.length > BEATS) throw new UserError(`One to ${BEATS} scenes for each idea.`);
      const from = new Set<number>(), beats = b.beats.map((x: any): Beat => {
        const n = x.from === null || x.from === undefined ? null : num(x.from, 'Scene', 0, BEATS), was = n === null ? null : i.beats[n], at = (v: unknown, n: string) => (v === null || v === undefined ? null : num(v, n, 0, 1));
        // Two scenes never share a picture. A new one for the first would take it from the second.
        if (n !== null && from.has(n)) throw new UserError('Each scene can stand there once.');
        if (n !== null) from.add(n);
        return { id: was?.id ?? id('scene'), pill: oneOf(x.pill, 'Label', PILLS), say: str(x.say, 'The words', 120, { optional: true }), secs: num(x.secs, 'Seconds', 1.5, 8), shot: was?.shot ?? null, to: was?.to ?? null, do: oneOf(x.do, 'Press', PRESSES), x: at(x.x, 'Where'), y: at(x.y, 'Where'), near: x.near === true };
      });
      return { ...i, bug: b.bug === true, name: str(b.name, 'Short name', 30, { optional: true }), title: [str(b.title, 'Title', 40, { optional: true }), str(b.title2, 'Title', 40, { optional: true })], line: str(b.line, 'One line', 160), refs, history: str(b.history, 'What you know', 600, { optional: true, multiline: true }), sure: b.sure === true, beats };
    });
  }
  drop(pid: string, iid: unknown, rev: unknown): Row {
    const p = this.seen(pid, rev), all = JSON.parse(p.ideas) as Idea[], gone = this.one(all, iid);
    return this.store(p, all.filter((i) => i !== gone));
  }
  /** Asks GitHub what is there already. Titles are other people's words: shown, never followed. */
  async look(pid: string, iid: unknown, q: unknown, rev: unknown): Promise<Row> {
    const p = this.seen(pid, rev), text = str(q, 'What to look for', 100);
    this.one(JSON.parse(p.ideas), iid);
    if (!p.repo) throw new UserError('Say which repository the app is in first.');
    // These words leave the machine.
    const no = this.unsafe([text]);
    if (no.length) throw new UserError(`Not sent to GitHub. ${no[0]}`, 409);
    const hits = await this.d.github.search(p.repo, text);
    // The answer took a moment. It is about the idea, so it goes to it as it is now, unless it went out or something was forgotten meanwhile.
    const now = this.row(pid), all = this.everywhere();
    if (now.repo !== p.repo) throw new UserError('You changed where the app is while GitHub was asked, so nothing was kept. Look again.', 409);
    if (now.posted_at) throw new UserError('It went out while GitHub was asked, so nothing was changed.', 409);
    if (recalled(this.d, text, all)) throw new UserError('You forgot these words while GitHub was asked, so nothing was kept.', 409);
    return this.change(now, iid, (i) => ({ ...i, looked: { words: text, at: Date.now(), hits: hits.map((h) => (recalled(this.d, h.title, all) ? { ...h, title: 'A title with words you forgot' } : h)), none: false } }));
  }
  none(pid: string, iid: unknown, on: unknown, rev: unknown): Row {
    return this.change(this.seen(pid, rev), iid, (i) => {
      if (!i.looked) throw new UserError('Look for it first.', 409);
      return { ...i, looked: { ...i.looked, none: on === true } };
    });
  }
  picture(pid: string, o: Record<string, unknown>, mime: string, data: Buffer): Row {
    const p = this.seen(pid, o.rev), side = oneOf(o.side, 'Which picture', SIDES), n = num(o.beat, 'Scene', 0, BEATS - 1), i = this.one(JSON.parse(p.ideas), o.idea);
    if (!i.beats[n]) throw new UserError('That scene is not here any more.', 404);
    const f = this.d.files.save(pid, mime === 'image/png' ? 'picture.png' : 'picture.jpg', mime, bare(data, mime));
    try {
      return this.change(p, i.id, (x) => ({ ...x, beats: x.beats.map((b, k) => (k === n ? { ...b, [side]: f.id } : b)) }));
    } catch (e) {
      this.d.files.drop(f.id);
      throw e;
    }
  }
  /** The owner posted it. From now on only what came of it changes, and its link, if it was the wrong one. */
  out(pid: string, url: unknown, rev: unknown): Row {
    const p = this.version(pid, rev), at = str(url, 'The link', 300);
    if (!/^https:\/\/[^\s"<>]+$/.test(at)) throw new UserError('Paste the link of your post. It begins with https://.');
    if (p.posted_at) return this.put(pid, { posted_url: at });
    const left = this.view(p).missing as { what: string }[];
    if (left.length) throw new UserError(`Not yet: ${left[0]!.what}`, 409);
    return this.put(pid, { posted_url: at, posted_at: Date.now() });
  }
  came(pid: string, iid: unknown, b: Record<string, unknown>, rev: unknown): Row {
    const p = this.version(pid, rev);
    if (!p.posted_at) throw new UserError('It is not out yet.', 409);
    return this.change(p, iid, (i) => ({ ...i, came: oneOf(b.came, 'What came of it', CAME), pr: b.pr ? num(b.pr, 'Pull request', 1, 1e9) : i.pr }));
  }
  bin(pid: string, rev: unknown): { ok: true } {
    this.version(pid, rev);
    this.d.db.run('DELETE FROM packs WHERE id = ?', pid);
    this.d.files.remove(pid);
    this.d.bus.emit('packs');
    return { ok: true };
  }

  // ---- inside ----
  /** One version, as the owner saw it. */
  private version(pid: string, rev: unknown): Row {
    if (!Number.isInteger(rev)) throw new UserError('Say which version this is about.');
    const p = this.row(pid);
    if (p.rev !== rev) throw new UserError('This changed since you opened it. Look at it again first.', 409);
    return p;
  }
  private seen(pid: string, rev: unknown): Row {
    const p = this.version(pid, rev);
    if (p.posted_at) throw new UserError('It is out already. Start a new one.', 409);
    return p;
  }
  private one(all: Idea[], iid: unknown): Idea {
    const i = all.find((x) => x.id === iid);
    if (!i) throw new UserError('That idea is not here any more.', 404);
    return i;
  }
  private change(p: Row, iid: unknown, to: (i: Idea) => Idea): Row {
    const all = JSON.parse(p.ideas) as Idea[], was = this.one(all, iid), now = to(was);
    return this.store(p, all.map((i) => (i === was ? now : i)));
  }
  /** Writes the ideas down first. Then the pictures that none of them shows any more go. */
  private store(p: Row, ideas: Idea[]): Row {
    const r = this.put(p.id, { ideas }), still = pictures(ideas);
    for (const f of pictures(JSON.parse(p.ideas))) if (!still.has(f)) this.d.files.drop(f!);
    return r;
  }
  private put(pid: string, patch: Record<string, unknown>): Row {
    const keys = Object.keys(patch);
    this.d.db.run(`UPDATE packs SET ${keys.map((k) => `${k} = ?`).join(', ')}, rev = rev + 1, updated_at = ? WHERE id = ?`, ...keys.map((k) => (k === 'ideas' ? JSON.stringify(patch[k]) : patch[k]) as string | number | null), Date.now(), pid);
    this.d.bus.emit('packs');
    return this.get(pid);
  }
}
