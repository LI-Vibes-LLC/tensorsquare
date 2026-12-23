// Your website: pages go out from here, and what visitors wrote comes in. Sending, publishing and taking back are each a press of the owner, in a paired browser. No agent and no bot has a tool for it.
// It writes in two folders of one repository, by commits that only ever go on top. What the files look like is agreed in site-kit/shape.ts, and the site checks them with the same function.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { alias, FOLDERS, mailProblem, problem, problems, SECTIONS, squareJsonProblem, stamp, type Cuts, type Item, type Mail, type Media, type Names, type Page, type SquareJson } from '../../site-kit/shape.ts';
import type { Row } from '../core/db.ts';
import { id, oneOf, secret, sha, str, UserError } from '../core/util.ts';
import { web, type Ask, type Reply, type Web } from '../core/web.ts';
import type { Secrets } from '../secrets.ts';
import { repoName } from './github.ts';
import { postId } from './links.ts';
import { drawn, names, uncovered } from './numbers.ts';
import type { Parts } from './parts.ts';
import { recalled, STILL_UP } from './scrub.ts';
import type { Source } from './share.ts';

const API = 'https://api.github.com', DATA = 'src/data/square', PICTURES = 'public/square', KEY = 'site-github', MAIL = 'site-mail';
/** Which name stands behind which letter, for all tests in one file. What belongs to one test is handled like a file of its own: reveals.json#<test>. */
const REVEALS = `${DATA}/reveals.json`;
const MOVING = ['sending', 'publishing', 'leaving'], WAIT = 15 * 60_000, MB = 1_000_000;
const HIDDEN = 'Your site does not show this page now. Somebody may have changed it there.';
/** The name git gives to what is in a file. The same content has the same name here and there, so nothing has to be fetched to compare it. */
const gitName = (b: Buffer) => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');

/** `file`: the picture as it lies here. One that was found on GitHub is only known by its git name, and that is enough to keep it there. */
interface Body { summary: string; markdown: string; media: Media[]; section: Page['section']; pictures: Record<string, { sha: string; file?: string }>; /** A model test, an episode or the board: its own fields. Then `summary` is only the line shown here. */ doc?: Doc; names?: Names }
/** What another part of the Square has for the website, without what this part adds: its id, address, version and time. */
export type Doc = { kind: Exclude<Item['kind'], 'page'> } & Record<string, unknown>;
interface Words { rev: number; title: string; slug: string; body: Body; published: number }
/** A version that is on main, or lies under the one that is. */
interface Up extends Words { files: Record<string, string> }
type Files = Map<string, { sha: string; data?: Buffer }>;
interface Commit { sha: string; tree: string; message: string }

/** No answer, or none that says anything. Nobody knows what happened, so it is looked at again, and never taken for a no. */
class Away extends Error {}
/** What this was about changed while it was under way. */
class Gone extends Error {}

const pathOf = (kind: string, slug: string) => `${DATA}/${kind === 'board' ? 'board' : `${FOLDERS[kind as keyof typeof FOLDERS]}/${slug}`}.json`;
const COMMON = ['v', 'id', 'slug', 'rev', 'title', 'published'];
/** Every piece of text in a value. */
const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
/** Plain words as Markdown that says the same: every line stays a line, and no sign in it turns into something else. */
const asMarkdown = (t: string) => t.trim().split('\n').map((l) => l.trim().replace(/&(?=#?\w+;)/g, '&amp;').replace(/[\\`*_[\]>#|~]/g, '\\$&').replace(/</g, '&lt;').replace(/^([-+])(?=\s)/, '\\$1').replace(/^(\d+)([.)])(?=\s)/, '$1\\$2')).join('\n').replace(/([^\n])\n(?=[^\n])/g, '$1  \n');
/** The first words of a text, for the line under a title. */
function firstWords(t: string): string {
  const s = t.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').split(/\n\s*\n/).map((x) => x.trim()).find((x) => x && !/^(#|>|```|[-*+] |\d+[.)] |\|)/.test(x))?.replace(/[*_`]/g, '').replace(/\s+/g, ' ') ?? '';
  if (s.length <= 200) return s;
  const cut = s.slice(0, 200), stop = Math.max(...['. ', '! ', '? '].map((x) => cut.lastIndexOf(x)));
  return stop > 60 ? cut.slice(0, stop + 1) : `${cut.slice(0, cut.lastIndexOf(' ')).replace(/[,;:]$/, '')}…`;
}
const slugOf = (t: string) => t.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/^(.{1,40})(?:-.*)?$/, '$1').slice(0, 40).replace(/-+$/, '') || 'page';
const branchOf = (slug: string) => `square/${slug}`;
/** Reads no more than it should. */
async function read(r: Reply, max: number): Promise<string> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const c of (r.body ?? []) as AsyncIterable<Uint8Array>) {
    if ((n += c.length) > max) throw new Away('The answer was longer than expected.');
    parts.push(c);
  }
  return Buffer.concat(parts).toString('utf8');
}
function address(v: unknown, field: string): URL {
  const t = str(v, field, 300);
  if (!/^https:\/\/[^\s"<>@\\]+$/i.test(t) || !URL.canParse(t)) throw new UserError(`${field} must start with https://.`);
  return new URL(t);
}
/** The cuts a site asks for, letter by letter. One that does not fit is left out, and is no reason to believe nothing else the site says. */
function cuts(v: unknown): Cuts | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  return Object.fromEntries((['A', 'B'] as const).flatMap((l) => {
    const c = (v as Row)[l];
    return c && !squareJsonProblem({ v: 1, commit: 'x', items: [], loops: { [l]: c } }) ? [[l, { w: c.w, h: c.h }]] : [];
  }));
}
/** Where a branch can be seen: the pattern the owner gave, or the name of their project on Cloudflare Pages. */
function pattern(v: unknown): string {
  const t = str(v, 'The preview address', 300).replace(/^([a-z0-9-]+)(?:\.pages\.dev)?$/i, 'https://{branch}.$1.pages.dev').replace(/\/+$/, '');
  if (t.split('{branch}').length !== 2 || address(t.replace('{branch}', 'x'), 'The preview address').hostname === 'x') throw new UserError('Write the preview address with {branch} in it, like https://{branch}.your-site.pages.dev.');
  return t;
}

export class Site {
  private readonly d: Parts;
  private readonly secrets: Secrets;
  private readonly end = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private more = false;
  private mail: Promise<{ got: number }> | null = null;
  /** When the key was last looked at, and until when GitHub is left alone. */
  private keyAt = 0;
  private rest = 0;
  /** How long between two looks while something is on its way. */
  every = 10_000;
  /** Replaced in tests, so that no test talks to GitHub or to a website. */
  fetch: Web = web;
  constructor(d: Parts, secrets: Secrets) {
    this.d = d;
    this.secrets = secrets;
  }
  stop(): void {
    this.end.abort();
    if (this.timer) clearTimeout(this.timer);
  }

  // ---- what the screen shows ----
  private site(): Row | undefined {
    return this.d.db.get('SELECT * FROM site');
  }
  private here(): Row {
    const s = this.site();
    if (!s) throw new UserError('Connect your website first.', 409);
    return s;
  }
  moving(): boolean {
    return !!this.d.db.get(`SELECT 1 x FROM site_items WHERE state IN ('sending','publishing','leaving') LIMIT 1`);
  }
  view(): { site: Row | null; items: Row[] } {
    const s = this.site(), key = !!this.secrets.get(MAIL);
    return {
      site: s ? { repo: s.repo, address: s.address, preview: s.preview, main: s.main, hasKey: !!this.secrets.get(KEY), mailKey: !key ? 'none' : s.mail_ok ? 'works' : 'made', speaks: !!s.speaks, mailAt: s.mail_at, signups: s.signups, loops: JSON.parse(this.d.marks.get('site-loops') ?? 'null'), trouble: s.key_error ?? s.trouble, troubleAt: s.key_error ? 'github' : s.trouble ? 'mailbox' : null } : null,
      items: this.d.db.all(`SELECT * FROM site_items ORDER BY CASE state WHEN 'preview' THEN 0 WHEN 'failed' THEN 1 ELSE 2 END, updated_at DESC`).map((i) => this.show(i)),
    };
  }
  /** `onSite`: the version that is on main now, which may be an older one. `can`: the presses that make sense, the first one first. `stale`: its draft in Share has other words by now. */
  private show(i: Row): Row {
    const s = this.site(), b = JSON.parse(i.body) as Body, top = this.top(i), web = (base: string) => (i.path ? new URL(i.path, `${base}/`).href : base), stale = this.stale(i);
    const again = i.state === 'failed' && ((i.at === 'publishing' && i.seen === i.rev && 'publish') || (i.at === 'leaving' && (top || i.landed) && 'back')), can = MOVING.includes(i.state) ? [] : [...(again ? [again] : []), ...(i.state === 'preview' ? [stale ? 'send' : 'publish'] : []), ...(['draft', 'back', 'failed'].includes(i.state) ? ['send'] : []), 'edit', ...(top ? ['back'] : []), ...(i.state === 'live' || top?.rev === i.rev ? [] : ['drop'])];
    return {
      id: i.id, kind: i.kind, slug: i.slug, rev: i.rev, title: i.title, summary: b.summary, section: b.section, state: i.state, piece: i.piece, error: i.error, votes: i.votes ? JSON.parse(i.votes) : null,
      url: s && top ? web(s.address) : null, previewUrl: s && i.branch_sha && i.seen === i.rev ? web(this.previewOf(s, i)) : null, onSite: top?.rev ?? null, can: [...new Set(can)], stale, picture: Object.values(b.pictures).map((p) => p.file).find((f) => f && !f.endsWith('.mp4')) ?? null,
      publishedAt: i.published_at, updatedAt: i.updated_at, votesAt: i.votes_at, guesses: b.doc?.kind === 'board' ? (b.doc.open as Row[]).map((c) => ({ what: c.what, guesses: (c.guesses as Row[]).map(({ who, day, because }) => ({ who, day, because })) })) : null, shows: b.doc ? (b.doc.state ?? (b.doc.winner ? 'over' : null)) : null, was: top?.body.doc?.state ?? (top?.body.doc?.winner ? 'over' : null),
    };
  }
  private top(i: Row): Up | undefined {
    return (JSON.parse(i.up) as Up[]).at(-1);
  }
  private stale(i: Row): boolean {
    const p = i.piece && i.piece_rev ? this.d.db.get('SELECT id FROM pieces WHERE id = ?', i.piece) : null;
    return !!p && this.d.share.get(p.id).rev !== i.piece_rev;
  }
  private previewOf(s: Row, i: Row): string {
    return s.preview.replace('{branch}', alias(branchOf(i.slug)));
  }
  /** One version, as the owner saw it. */
  private seen(iid: string, rev: unknown): Row {
    if (!Number.isInteger(rev)) throw new UserError('Say which version this is about.');
    const i = this.d.db.get('SELECT * FROM site_items WHERE id = ?', iid);
    if (!i) throw new UserError('That page is not here any more.', 404);
    if (i.rev !== rev) throw new UserError('This page changed since you opened it. Look at the new version first.', 409);
    return i;
  }
  /** The same, for what cannot be done while it is on its way. */
  private still(iid: string, rev: unknown): Row {
    const i = this.seen(iid, rev);
    if (MOVING.includes(i.state)) throw new UserError('It is on its way. Wait until it is there.', 409);
    return i;
  }

  // ---- connecting ----
  /** The key is looked at before anything is kept: it can write here, and it opens no other private repository. */
  async connect(o: Record<string, unknown>): Promise<void> {
    const repo = repoName(o.repo), web = address(o.address, 'The address'), preview = pattern(o.preview), typed = str(o.key, 'Key', 300, { optional: true }), had = this.site(), { db } = this.d;
    if (web.pathname !== '/' || web.search || web.hash) throw new UserError('Type only the address of the site, like https://your-site.com.');
    if (this.moving()) throw new UserError('Something is on its way to your site. Wait until it is there.', 409);
    const moved = !!had && had.repo !== repo, key = typed || (moved ? null : this.secrets.get<string>(KEY)), up = db.all('SELECT * FROM site_items').flatMap((i) => this.top(i) ?? []);
    if (moved && !key) throw new UserError('That is another repository, so it needs a key of its own.', 409);
    const at = { repo, key: key ?? undefined }, main = key ? await this.may(repo, key) : (had?.main ?? 'main');
    if (moved && up.length) {
      const on = await this.branch(main, at), now = on && (await this.there(up.flatMap((u) => Object.keys(u.files)), on.sha, at));
      if (!now || up.some((u) => Object.entries(u.files).some(([p, x]) => now.get(p) !== x))) throw new UserError(`Pages from here are on your site from ${had.repo}. Take them back first.`, 409);
    }
    const r = await this.fetch(`${web.origin}/square.json`, { redirect: 'manual', signal: this.signal(), headers: { 'user-agent': 'TensorSquare' } }).catch(() => null), to = r && r.status >= 300 && r.status < 400 ? r.headers.get('location') : null;
    if (to && URL.canParse(to, web.origin) && new URL(to, web.origin).origin !== web.origin) throw new UserError(`Your site sends visitors on to ${new URL(to, web.origin).origin}. Use that address.`);
    if (this.moving()) throw new UserError('Something is on its way to your site. Wait until it is there.', 409);
    if (typed) this.secrets.set(KEY, typed);
    db.run(`INSERT INTO site(id, repo, address, preview, main, created_at) VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET repo = excluded.repo, address = excluded.address, preview = excluded.preview, main = excluded.main, key_error = NULL, again = 1, old = CASE WHEN repo = excluded.repo THEN old ELSE '[]' END`, repo, web.origin, preview, main, Date.now());
    if (had && had.address !== web.origin) {
      db.run('UPDATE site SET mail_ok = 0, trouble = NULL, signups = NULL, mail_at = NULL');
      this.d.marks.set('site-loops', 'null');
    }
    this.d.bus.emit('site');
    // What the Square has there already, and whether the site speaks our language. If it cannot be read now, the clock does it.
    if (key) await this.quietly(() => this.adopt());
    this.keyAt = Date.now();
    await this.quietly(() => this.look());
  }
  /** Gives the name of the branch the site is built from. */
  private async may(repo: string, key: string): Promise<string> {
    if (!/^github_pat_\w{20,}$/.test(key)) throw new UserError('Use a fine-grained key from GitHub. It starts with github_pat_. The other kinds reach everything that you can reach.');
    const ask = (path: string, o = {}) => this.ask(path, { key, ...o }).catch((e) => {
      throw e instanceof Away ? new UserError(e.message, 502) : e;
    });
    const r = await ask(`/repos/${repo}`);
    if (r.status !== 200) throw new UserError(`That key does not reach ${repo}. On GitHub, choose “Only select repositories” and pick it.`, 409);
    const others = await ask('/user/repos?visibility=private&per_page=100');
    if (others.status !== 200 || !Array.isArray(others.json)) throw new UserError('GitHub did not say what else that key reaches, so it was not kept.', 409);
    const more = others.json.filter((x: any) => x?.private !== false && String(x?.full_name).toLowerCase() !== repo);
    if (more.length) throw new UserError(`That key also opens ${more.length === 1 ? 'another private repository' : `${more.length} other private repositories`} (${more.slice(0, 2).map((x: any) => x.full_name).join(', ')}). Make a narrower one: on GitHub, choose “Only select repositories” and pick ${repo} alone.`, 409);
    // A key may read and still not write. A few words that nothing points to show it, and GitHub throws them away by itself.
    const w = await ask(`/repos/${repo}/git/blobs`, { method: 'POST', body: { content: 'TensorSquare', encoding: 'utf-8' } });
    if (w.status === 409) throw new UserError('That repository is empty. Put your site in it first.', 409);
    if (w.status !== 201) throw new UserError('That key can read the repository and not write to it. On GitHub, set Contents to “Read and write”.', 409);
    const main = String(r.json?.default_branch ?? '');
    if (!/^[\w.-]+(\/[\w.-]+)*$/.test(main)) throw new UserError('The main branch of that repository has a name that is not used here.', 409);
    return main;
  }
  /** Both keys go. The site stays as it is, with every page on it. */
  async disconnect(): Promise<void> {
    if (this.moving()) throw new UserError('Something is on its way to your site. Wait until it is there.', 409);
    if (this.site()) await this.quietly(() => this.tidy());
    for (const k of [KEY, MAIL]) this.secrets.set(k, null);
    this.d.db.run('DELETE FROM site');
    this.d.marks.set('site-loops', 'null');
    this.d.bus.emit('site');
  }
  /** Made here and shown once. The one before it opens nothing from now on. */
  mailKey(): { key: string } {
    this.here();
    const key = secret(32);
    this.secrets.set(MAIL, key);
    this.d.db.run('UPDATE site SET mail_ok = 0, trouble = NULL');
    this.d.bus.emit('site');
    return { key };
  }

  // ---- the pages ----
  /** A page from a draft in Share, or the newest words of that draft for the page it has. Nothing leaves by this. A graphic brings its picture along, drawn by the owner's browser: a site takes no SVG. */
  page(o: Record<string, unknown>): Row {
    this.here();
    const { db } = this.d, p = this.d.share.forSite(str(o.piece, 'Draft', 80), o.rev), had = db.get('SELECT * FROM site_items WHERE piece = ?', p.id), png = this.picture(p, o);
    if (had) {
      if (MOVING.includes(had.state)) throw new UserError('It is on its way. Wait until it is there.', 409);
      return this.show(this.refresh(had, p, png));
    }
    const made = this.from(p, png?.sha), iid = id('page'), now = Date.now(), slug = this.free(slugOf(made.title)), pictures = this.keep(iid, png);
    const body: Body = { summary: firstWords(made.said) || made.title, markdown: made.markdown, media: this.placed(made.media, slug), section: p.kind === 'article' ? 'news' : 'notes', pictures };
    db.run(`INSERT INTO site_items(id, kind, slug, title, body, piece, piece_rev, projects, state, wrote, since, created_at, updated_at) VALUES(?,'page',?,?,?,?,?,?,'draft',?,?,?,?)`, iid, slug, made.title, JSON.stringify(body), p.id, p.rev, JSON.stringify(p.origin.projects), now, now, now, now);
    this.d.bus.emit('site');
    return this.show(this.row(iid)!);
  }
  private row(iid: string): Row | undefined {
    return this.d.db.get('SELECT * FROM site_items WHERE id = ?', iid);
  }
  private picture(p: Row, o: Record<string, unknown>): { data: Buffer; sha: string } | null {
    if (p.kind !== 'graphic') return null;
    if (!o.picture) throw new UserError('The picture did not come along. Open the graphic and try again.', 409);
    if (o.rev === undefined) throw new UserError('Say which version this is about.');
    const data = Buffer.from(str(o.picture, 'The picture', 7 * MB).replace(/^data:image\/png;base64,/, ''), 'base64');
    if (data.length < 33 || !data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || data.toString('latin1', 12, 16) !== 'IHDR') throw new UserError('That is not a picture.', 415);
    if (data.length > 5 * MB) throw new UserError('That picture is too large. A site takes 5 MB.', 413);
    return { data, sha: gitName(data) };
  }
  private keep(iid: string, png: { data: Buffer; sha: string } | null): Body['pictures'] {
    return png ? { 'picture.png': { sha: png.sha, file: this.d.files.save(iid, 'picture.png', 'image/png', png.data).id } } : {};
  }
  /** What a draft becomes on a page. Films are links there, never files. */
  private from(p: Row, picture?: string): { title: string; markdown: string; said: string; media: Media[] } {
    const b = p.body;
    if (p.kind === 'article') return { title: String(b.headline).slice(0, 160), markdown: String(b.markdown).trim().replace(/^# [^\n]*\n+/, ''), said: String(b.markdown), media: [] };
    const out = { title: String(p.title).slice(0, 160), markdown: asMarkdown(b.text), said: String(b.text), media: [] as Media[] };
    if (p.kind === 'graphic' && picture) out.media.push({ type: 'image', src: 'picture.png', alt: b.alt });
    if (p.kind === 'video') {
      const film = p.posted_url ? postId(p.posted_url) : null;
      if (!film?.startsWith('yt:')) throw new UserError('Post the video on YouTube first, and paste its link in Share. On your site a film is a link, never a file.', 409);
      out.media.push({ type: 'youtube', id: film.slice(3), alt: p.title });
    }
    return out;
  }
  private placed(media: Media[], slug: string): Media[] {
    return media.map((m) => (m.type === 'image' ? { ...m, src: `/square/${slug}/${m.src.split('/').at(-1)}` } : m));
  }
  /** The newest words of the draft. What the owner wrote for the page itself stays: its title, its summary, its address and its place. */
  private refresh(i: Row, p: Row, png: { data: Buffer; sha: string } | null): Row {
    const b = JSON.parse(i.body) as Body, made = this.from(p, png?.sha), media = this.placed(made.media, i.slug), same = b.markdown === made.markdown && JSON.stringify(b.media) === JSON.stringify(media) && (!png || b.pictures['picture.png']?.sha === png.sha);
    if (same) {
      this.d.db.run('UPDATE site_items SET piece_rev = ? WHERE id = ?', p.rev, i.id);
      return this.row(i.id)!;
    }
    this.write(i, { title: i.title, slug: i.slug, body: { ...b, markdown: made.markdown, media, pictures: this.keep(i.id, png) } }, p);
    return this.row(i.id)!;
  }
  /** New words: a new version, and a draft again. What is on the site stays as it is until the new one is published. */
  private write(i: Row, w: { title: string; slug: string; body: Body }, p?: Row): void {
    const { db } = this.d, now = Date.now();
    db.tx(() => {
      this.unsure(i);
      if (w.slug !== i.slug) this.leave(i);
      db.run(`UPDATE site_items SET title = ?, slug = ?, body = ?, rev = rev + 1, state = 'draft', at = NULL, landed = NULL, error = CASE WHEN error = ? THEN error END, wrote = ?, updated_at = ? WHERE id = ?`, w.title, w.slug, JSON.stringify(w.body), STILL_UP, now, now, i.id);
      if (p) db.run('UPDATE site_items SET piece_rev = ?, projects = ? WHERE id = ?', p.rev, JSON.stringify(p.origin.projects), i.id);
    });
    this.sweep(i.id);
    this.d.bus.emit('site');
  }
  /** GitHub never said whether this one arrived. Then main is read again, so that nothing is on the site that is not known here. */
  private unsure(i: Row): void {
    if (i.at === 'publishing' && !i.landed) this.d.db.run('UPDATE site SET again = 1');
  }
  /** Its branch is not needed any more. */
  private leave(i: Row): void {
    if (!i.branch_sha) return;
    this.d.db.run(`UPDATE site SET old = json_insert(old, '$[#]', json_object('branch', ?, 'sha', ?))`, i.branch, i.branch_sha);
    this.d.db.run('UPDATE site_items SET branch = NULL, branch_sha = NULL WHERE id = ?', i.id);
  }
  /** Pictures that no version uses any more. */
  private sweep(iid: string): void {
    const i = this.row(iid), used = i ? i.body + i.up : '';
    for (const f of this.d.db.all('SELECT id FROM files WHERE owner = ?', iid)) if (!used.includes(f.id)) this.d.files.drop(f.id);
  }
  /** Two pages never share an address, or a preview: long names of branches are cut short there. */
  private taken(slug: string, but = ''): boolean {
    return this.d.db.all('SELECT id, slug, up FROM site_items WHERE id != ?', but).some((x) => [x.slug, this.top(x)?.slug ?? x.slug].some((y) => y === slug || alias(branchOf(y)) === alias(branchOf(slug))));
  }
  private free(slug: string): string {
    if (!this.taken(slug)) return slug;
    for (let n = 2; ; n++) {
      const next = `${slug.slice(0, 20 - String(n).length).replace(/-+$/, '')}-${n}`;
      if (!this.taken(next)) return next;
    }
  }
  edit(iid: string, o: Record<string, unknown>, rev: unknown): Row {
    const i = this.still(iid, rev), b = JSON.parse(i.body) as Body, title = 'title' in o ? str(o.title, 'Title', 160) : i.title, slug = 'slug' in o ? str(o.slug, 'The end of its address', 60).toLowerCase() : i.slug;
    const section = 'section' in o ? oneOf(o.section, 'Where', SECTIONS) : b.section, summary = 'summary' in o ? str(o.summary, 'The sentence under the title', 400) : b.summary;
    if (b.doc && (title !== i.title || section !== b.section || summary !== b.summary || (i.kind === 'board' && slug !== i.slug))) throw new UserError(`Change that where ${i.kind === 'test' ? 'the test' : i.kind === 'board' ? 'the board' : 'the episode'} is. Only the end of its address is changed here.`, 409);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) throw new UserError('The end of its address takes small letters, numbers and single dashes.');
    if (slug !== i.slug && this.taken(slug, iid)) throw new UserError('Another page has that address, or one that begins the same. Choose another.', 409);
    if (title === i.title && slug === i.slug && section === b.section && summary === b.summary) return this.show(i);
    const body = { ...b, summary, section };
    // Its pictures lie in a folder with its name, and move along.
    this.write(i, { title, slug, body: slug === i.slug ? body : JSON.parse(JSON.stringify(body).replaceAll(`/square/${i.slug}/`, `/square/${slug}/`)) });
    return this.show(this.row(iid)!);
  }
  /** A model test, an episode or the board, as the part that made it has it now. A new version only if something is different. `quick`: only what the owner sees in the same press is new (who was who, the count, a new guess), so it needs no preview. Its first version always does. */
  put(o: { id: string; title: string; summary: string; doc: Doc; names?: Names; pictures?: Record<string, string>; projects: string[]; quick?: boolean }): Row {
    this.here();
    const { db, files } = this.d, had = this.row(o.id), slug = had?.slug ?? (o.doc.kind === 'board' ? 'board' : this.free(slugOf(o.title)));
    if (had && MOVING.includes(had.state)) throw new UserError('It is on its way to your site. Wait until it is there.', 409);
    // Nobody but the board may stand where the board stands.
    if (!had && o.doc.kind === 'board' && this.taken(slug)) throw new UserError('Another page has the address “board”. Give that one another address first.', 409);
    const old = had ? (JSON.parse(had.body) as Body) : null, pictures: Body['pictures'] = {}, made: string[] = [];
    for (const [name, fid] of Object.entries(o.pictures ?? {})) {
      const { row, path } = files.open(fid), data = fs.readFileSync(path), sha = gitName(data), same = old?.pictures[name];
      if (same?.sha === sha && same.file) pictures[name] = same;
      else made.push((pictures[name] = { sha, file: files.save(o.id, name, row.mime, data).id }).file!);
    }
    const body: Body = { summary: o.summary, markdown: '', media: [], section: 'tests', pictures, doc: JSON.parse(JSON.stringify(o.doc).replaceAll('/square/./', `/square/${slug}/`)), ...(o.names ? { names: o.names } : {}) };
    if (had && had.title === o.title && JSON.stringify(old) === JSON.stringify(body)) return this.show(had);
    const now = Date.now(), quick = !!o.quick && !!had && this.top(had)?.slug === slug;
    if (had) this.write(had, { title: o.title, slug, body });
    else db.run(`INSERT INTO site_items(id, kind, slug, title, body, state, wrote, since, created_at, updated_at) VALUES(?,?,?,?,?,'draft',?,?,?,?)`, o.id, o.doc.kind, slug, o.title, JSON.stringify(body), now, now, now, now);
    // The preview of the version before says nothing about this one.
    if (quick) this.leave(this.row(o.id)!);
    db.run(`UPDATE site_items SET projects = ?, seen = CASE WHEN ? THEN rev ELSE seen END, state = CASE WHEN ? THEN 'preview' ELSE state END WHERE id = ?`, JSON.stringify(o.projects), +quick, +quick, o.id);
    this.d.bus.emit('site');
    return this.show(this.row(o.id)!);
  }
  /** What is live, with only this about it changed: who was who may be known now, or the vote is over. Everything else stays letter for letter, so it needs no preview. */
  turn(iid: string, patch: Record<string, unknown>): Row {
    const i = this.row(iid), top = i && this.top(i);
    if (!i || i.state !== 'live' || !top?.body.doc) throw new UserError('It is not on your website the way you see it here. Publish it first, or throw the change away.', 409);
    this.write(i, { title: top.title, slug: top.slug, body: { ...top.body, doc: { ...top.body.doc, ...patch } } });
    this.leave(this.row(iid)!);
    this.d.db.run(`UPDATE site_items SET state = 'preview', seen = rev WHERE id = ?`, iid);
    return this.show(this.row(iid)!);
  }
  /** What stands here for this, or null. */
  about(iid: string): Row | null {
    const i = this.row(iid);
    return i ? this.show(i) : null;
  }
  connected(): boolean {
    return !!this.site();
  }
  /** Something that never was on the site goes. A change to a page that is there goes back to the words that are there. */
  drop(iid: string, rev: unknown): { gone: boolean } {
    const i = this.still(iid, rev), top = this.top(i);
    if (i.state === 'live' || top?.rev === i.rev) throw new UserError('It is on your site. Take it back first.', 409);
    this.d.db.tx(() => {
      this.unsure(i);
      this.leave(i);
      if (top) this.d.db.run(`UPDATE site_items SET title = ?, slug = ?, body = ?, rev = rev + 1, piece_rev = NULL, state = 'live', at = NULL, landed = NULL, error = CASE WHEN error = ? THEN error END, updated_at = ? WHERE id = ?`, top.title, top.slug, JSON.stringify(top.body), STILL_UP, Date.now(), iid);
      else this.d.db.run('DELETE FROM site_items WHERE id = ?', iid);
    });
    this.sweep(iid);
    this.d.bus.emit('site');
    this.d.hub.aside(this.quietly(() => this.tidy()));
    return { gone: !top };
  }

  // ---- the three presses ----
  /** To its preview, where the owner looks at it. */
  send(iid: string, rev: unknown): Row {
    let i = this.seen(iid, rev);
    if (i.state === 'sending') return this.show(i);
    i = this.still(iid, rev);
    this.ready();
    if (this.stale(i)) {
      const p = this.d.share.forSite(i.piece);
      if (p.kind === 'graphic') throw new UserError('The graphic changed in Share since this page was made. Put it on the website once more, so the new picture comes along.', 409);
      i = this.refresh(i, p, null);
    }
    if (i.state === 'live') throw new UserError('That version is on your site already.', 409);
    if (i.state === 'preview') return this.show(i);
    this.allowed(i);
    return this.go(i, 'sending');
  }
  /** What was seen at the preview goes to the site. */
  publish(iid: string, rev: unknown): Row {
    let i = this.seen(iid, rev);
    if (i.state === 'publishing') return this.show(i);
    i = this.still(iid, rev);
    const s = this.ready();
    if (i.seen !== i.rev || !['preview', 'failed'].includes(i.state)) throw new UserError(i.state === 'live' ? 'That version is on your site already.' : 'Look at its preview first.', 409);
    if (!s.speaks) throw new UserError('Your site does not know the Square yet. Publishing starts when it answers at /square.json.', 409);
    if (this.stale(i)) throw new UserError('The draft in Share changed since this preview was made. Make the preview again.', 409);
    this.allowed(i);
    if (!this.top(i)) this.d.db.run('UPDATE site_items SET published_at = ? WHERE id = ?', Date.now(), iid);
    return this.go(i, 'publishing');
  }
  /** The site gets back what was there before this version: an older one, or nothing. */
  back(iid: string, rev: unknown): Row {
    let i = this.seen(iid, rev);
    if (i.state === 'leaving') return this.show(i);
    i = this.still(iid, rev);
    this.ready();
    // It is gone from GitHub already, and only the site did not show that yet. So it waits once more, and takes nothing else back.
    if (i.state === 'failed' && i.at === 'leaving' && i.landed) return this.go(i, 'leaving', i.landed);
    if (!this.top(i)) throw new UserError('It is not on your site.', 409);
    return this.go(i, 'leaving');
  }
  private ready(): Row {
    const s = this.here();
    if (!this.secrets.get(KEY)) throw new UserError('There is no GitHub key for your website. Add one first.', 409);
    return s;
  }
  private go(i: Row, state: string, landed: string | null = null): Row {
    this.d.db.run('UPDATE site_items SET state = ?, at = NULL, landed = ?, error = NULL, since = ?, updated_at = ? WHERE id = ?', state, landed, Date.now(), Date.now(), i.id);
    this.d.bus.emit('site');
    this.rest = 0;
    this.d.hub.aside(this.step());
    return this.show(this.row(i.id)!);
  }
  /** The same questions as for a post, asked each time before anything leaves. The draft may have changed, a project may be closed by now, and words may have been forgotten. */
  private allowed(i: Row): void {
    const { db, bank, share } = this.d, b = JSON.parse(i.body) as Body, own = `${i.title}\n${b.summary}`, all = [i.title, i.slug.replaceAll('-', ' '), b.summary, b.markdown, ...b.media.flatMap((m) => [m.alt, m.type === 'text' ? m.text : '']), ...strings(b.doc)], text = all.join('\n');
    const piece = i.piece && db.get('SELECT 1 x FROM pieces WHERE id = ?', i.piece) ? share.forSite(i.piece) : null, projects = JSON.parse(i.projects) as string[];
    const shut = projects.filter((x) => x !== 'general').map((x) => share.closed(x)).find(Boolean), never = share.neverSaid(text);
    if (shut) throw new UserError(shut, 409);
    if (this.forgotten(i)) throw new UserError('It holds words you asked to forget. Take them out first.', 409);
    if (never.length) throw new UserError(`It mentions something on your never-say list: ${never.join(', ')}.`, 409);
    if (bank.redact(text).text !== text) throw new UserError('Something in it looks like a key or a password. Take it out first.', 409);
    // The words of the draft were checked there. A title and a summary may be new, so their numbers must stand in the draft or on what it rests on.
    const loose = b.doc ? [] : names(uncovered(own, [...((piece?.sources ?? []) as Source[]), ...drawn(b.markdown)]));
    if (loose.length) throw new UserError(`Check these numbers in the title and the summary: ${loose.join(', ')}. The draft does not say them.`, 409);
    const near = (kind: string, slug: string) => pathOf(kind, slug).slice(DATA.length + 1), files: Record<string, unknown> = {}, reveals: Record<string, unknown> = { v: 1 };
    for (const x of [...db.all('SELECT * FROM site_items WHERE id != ?', i.id).flatMap((x) => { const t = this.top(x); return t ? [{ x, w: t as Words }] : []; }), { x: i, w: this.words(i) }]) {
      files[near(x.x.kind, x.w.slug)] = this.pageOf(x.x.id, x.w);
      if (x.w.body.names) reveals[x.x.id] = x.w.body.names;
    }
    if (i.kind === 'test' && b.doc?.state === 'open' && this.d.tests.names(i.id, text)) throw new UserError('It names one of the two models, and people vote before they may know. Say it without the name, also in its address.', 409);
    const no = problems({ ...files, ...(Object.keys(reveals).length > 1 ? { 'reveals.json': reveals } : {}) })[0];
    if (no) throw new UserError(`Your site would not take it. ${no}`, 409);
  }
  /** Does it hold words the owner had forgotten? Also when that was said while it was on the site. */
  private forgotten(i: Row): boolean {
    const b = JSON.parse(i.body) as Body;
    return !!this.d.db.get('SELECT 1 x FROM bank_erased WHERE hash = ?', `x:${sha(`change:${i.id}:${i.rev}`)}`) || !!recalled(this.d, [i.title, b.summary, b.markdown, b.media, ...strings(b.doc)], [...new Set(['general', ...(JSON.parse(i.projects) as string[])])]);
  }

  // ---- its files ----
  private words(i: Row): Words {
    return { rev: i.rev, title: i.title, slug: i.slug, body: JSON.parse(i.body), published: i.published_at ?? i.wrote };
  }
  private pageOf(iid: string, w: Words): Item {
    const { doc } = w.body;
    if (doc) {
      const { kind, ...rest } = doc;
      return { v: 1, kind, id: iid, slug: w.slug, rev: w.rev, title: w.title, published: stamp(new Date(w.published)), ...rest } as unknown as Item;
    }
    return { v: 1, kind: 'page', id: iid, slug: w.slug, rev: w.rev, title: w.title, published: stamp(new Date(w.published)), summary: w.body.summary, markdown: w.body.markdown, media: w.body.media, section: w.body.section };
  }
  private filesOf(iid: string, w: Words): Files {
    const text = Buffer.from(`${JSON.stringify(this.pageOf(iid, w), null, 2)}\n`);
    return new Map<string, { sha: string; data?: Buffer }>([[pathOf(w.body.doc?.kind ?? 'page', w.slug), { sha: gitName(text), data: text }], ...this.nameFile(iid, w.body.names), ...Object.entries(w.body.pictures).map(([name, p]) => [`${PICTURES}/${w.slug}/${name}`, { sha: p.sha, ...(p.file ? { data: fs.readFileSync(this.d.files.open(p.file).path) } : {}) }] as const)]);
  }

  /** Who is who in one test, as if it were a file. */
  private nameFile(iid: string, n: Names | undefined): [string, { sha: string; data: Buffer }][] {
    if (!n) return [];
    const data = Buffer.from(JSON.stringify({ A: n.A, B: n.B }));
    return [[`${REVEALS}#${iid}`, { sha: gitName(data), data }]];
  }

  // ---- GitHub ----
  private signal(ms = 20_000): AbortSignal {
    return AbortSignal.any([this.end.signal, AbortSignal.timeout(ms)]);
  }
  private async ask(path: string, o: { method?: string; body?: object; key?: string } = {}): Promise<{ status: number; json: any }> {
    const key = o.key ?? this.secrets.get<string>(KEY);
    if (!key) throw new UserError('There is no GitHub key for your website. Add one first.', 409);
    const r = await this.fetch(`${API}${path}`, { method: o.method ?? 'GET', redirect: 'manual', signal: this.signal(o.body ? 60_000 : 20_000), headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10', 'user-agent': 'TensorSquare', authorization: `Bearer ${key}`, ...(o.body ? { 'content-type': 'application/json' } : {}) }, ...(o.body ? { body: JSON.stringify(o.body) } : {}) }).catch(() => null);
    if (this.end.signal.aborted) throw new Gone();
    if (!r) throw new Away('GitHub did not answer.');
    if (r.status >= 500 || r.status === 429 || (r.status === 403 && (r.headers.get('x-ratelimit-remaining') === '0' || r.headers.has('retry-after')))) throw new Away(r.status >= 500 ? `GitHub answered with an error (${r.status}).` : 'GitHub asks for a pause.');
    if (r.status === 401) {
      const why = 'GitHub does not take the key for your website any more. It may have run out. Make a new one.';
      if (!o.key) (this.d.db.run('UPDATE site SET key_error = ?', why), this.d.bus.emit('site'));
      throw new UserError(o.key ? 'GitHub does not take that key. Copy it once more, or make a new one.' : why, 409);
    }
    if (r.status >= 300 && r.status < 400) throw new UserError('That repository has another name on GitHub now. Connect your website with the new one.', 409);
    const text = await read(r, 20 * MB).catch(() => null);
    if (text === null) throw new Away('The answer from GitHub was cut off.');
    if (r.status === 403 && /rate limit/i.test(text)) throw new Away('GitHub asks for a pause.');
    try {
      return { status: r.status, json: text ? JSON.parse(text) : null };
    } catch {
      if (r.ok) throw new Away('GitHub sent something that cannot be read.');
      return { status: r.status, json: null };
    }
  }
  private no(r: { status: number; json: any }): UserError {
    return new UserError(r.status === 403 || r.status === 404 ? 'GitHub did not let the key do that. It needs Contents set to “Read and write”, and the branch must not be protected.' : `GitHub said no (${r.status}): ${String(r.json?.message ?? 'without a reason').slice(0, 160)}`, 409);
  }
  private async branch(name: string, at: { repo?: string; key?: string } = {}): Promise<Commit | null> {
    const repo = at.repo ?? this.here().repo, r = await this.ask(`/repos/${repo}/git/ref/heads/${name}`, { key: at.key });
    if (r.status === 404) return null;
    if (r.status !== 200 || !r.json?.object?.sha) throw this.no(r);
    const c = await this.ask(`/repos/${repo}/git/commits/${r.json.object.sha}`, { key: at.key });
    if (c.status !== 200) throw this.no(c);
    return { sha: r.json.object.sha, tree: c.json.tree.sha, message: String(c.json.message) };
  }
  /** The files in one folder at one commit, by the names git gives them. */
  private async folder(name: string, commit: string, at: { repo?: string; key?: string } = {}): Promise<Map<string, string>> {
    const r = await this.ask(`/repos/${at.repo ?? this.here().repo}/contents/${name}?ref=${commit}`, { key: at.key });
    if (r.status === 404) return new Map();
    if (r.status !== 200 || !Array.isArray(r.json)) throw this.no(r);
    return new Map(r.json.filter((x: any) => x.type === 'file').map((x: any) => [String(x.path), String(x.sha)]));
  }
  private async there(paths: Iterable<string>, commit: string, at: { repo?: string; key?: string } = {}): Promise<Map<string, string>> {
    const out = new Map<string, string>(), all = [...paths];
    for (const f of new Set(all.map((p) => p.slice(0, p.lastIndexOf('/'))))) for (const [p, x] of await this.folder(f, commit, at)) out.set(p, x);
    if (all.some((p) => p.includes('#')) && out.has(REVEALS)) for (const [iid, n] of Object.entries(await this.reveals(out.get(REVEALS)!, at))) for (const [p, f] of this.nameFile(iid, n as Names)) out.set(p, f.sha);
    return out;
  }
  /** What stands in reveals.json, by the name git gives it. */
  private async reveals(blob: string | undefined, at: { repo?: string; key?: string } = {}): Promise<Record<string, Names>> {
    if (!blob) return {};
    const r = await this.ask(`/repos/${at.repo ?? this.here().repo}/git/blobs/${blob}`, { key: at.key });
    if (r.status !== 200) throw this.no(r);
    let j: any;
    try {
      j = JSON.parse(Buffer.from(String(r.json?.content ?? ''), 'base64').toString('utf8'));
    } catch { /* said below */ }
    if (!j || problem('reveals.json', j)) throw new UserError(`Somebody changed ${REVEALS} on GitHub, and it does not fit any more. Look at it there.`, 409);
    const { v, ...names } = j;
    return names;
  }
  /** What has to change so that these files stand where `was` stood. Only what the Square put there last may be touched. */
  private change(now: Map<string, string>, was: Record<string, string>, want: Files): Map<string, { sha: string; data?: Buffer } | null> {
    const out = new Map<string, { sha: string; data?: Buffer } | null>();
    for (const p of new Set([...Object.keys(was), ...want.keys()])) {
      if (!p.startsWith(`${DATA}/`) && !p.startsWith(`${PICTURES}/`)) throw new Error(`Outside of the two folders: ${p}`);
      if (now.get(p) !== was[p]) throw new UserError(`Somebody else changed ${p.split('#')[0]} on GitHub, so nothing was done. Look at it there. To go on from what is there now, save the connection once more.`, 409);
      const f = want.get(p);
      if (f ? f.sha !== now.get(p) : now.has(p)) out.set(p, f ?? null);
    }
    return out;
  }
  /** A commit that no branch shows yet. Until one does, nobody sees it. `on` is the one these files are changed from. */
  private async commit(on: Commit, parent: string, change: Map<string, { sha: string; data?: Buffer } | null>, message: string): Promise<string> {
    const git = `/repos/${this.here().repo}/git`, post = async (what: string, body: object) => {
      const r = await this.ask(`${git}/${what}`, { method: 'POST', body });
      if (r.status !== 201 || !r.json?.sha) throw this.no(r);
      return String(r.json.sha);
    };
    const files = new Map([...change].filter(([p]) => !p.includes('#'))), who = [...change].filter(([p]) => p.includes('#'));
    if (who.length) {
      // One file for all tests. Only what belongs to this one changes in it.
      const all = await this.reveals((await this.folder(DATA, on.sha)).get(REVEALS));
      for (const [p, f] of who) if (f?.data) all[p.split('#')[1]!] = JSON.parse(f.data.toString('utf8')); else delete all[p.split('#')[1]!];
      const text = Buffer.from(`${JSON.stringify({ v: 1, ...all }, null, 2)}\n`);
      files.set(REVEALS, { sha: gitName(text), data: text });
    }
    for (const f of files.values()) if (f?.data && (await post('blobs', { content: f.data.toString('base64'), encoding: 'base64' })) !== f.sha) throw new UserError('GitHub kept something else than was sent. Nothing was published.', 409);
    const next = await post('trees', { base_tree: on.tree, tree: [...files].map(([path, f]) => ({ path, mode: '100644', type: 'blob', sha: f?.sha ?? null })) });
    return post('commits', { message, tree: next, parents: [parent] });
  }
  /** `asked` is asked twice: before the words go to GitHub, and at the last moment before anybody can see them. */
  private async toBranch(i: Row, asked: () => void): Promise<string> {
    const s = this.here(), name = branchOf(i.slug), on = await this.mainOf(s), had = await this.branch(name), want = this.filesOf(i.id, this.words(i)), was = this.top(i)?.files ?? {};
    // It is there already: the answer to an earlier try got lost.
    if (had?.message.includes(this.mark(i)) && this.same(await this.there([...Object.keys(was), ...want.keys()], had.sha), was, want)) {
      this.d.db.run('UPDATE site_items SET branch = ?, branch_sha = ? WHERE id = ?', name, had.sha, i.id);
      return had.sha;
    }
    if (had && had.sha !== i.branch_sha && !had.message.includes(`[${i.id} r`)) throw new UserError(`There is a branch called ${name} that the Square did not make. Delete it on GitHub, or give the page another address.`, 409);
    asked();
    const files = this.change(await this.there([...Object.keys(was), ...want.keys()], on.sha), was, want), next = await this.commit(on, had?.sha ?? on.sha, files, this.message(i));
    asked();
    // Written down first, so that the branch is known as ours whatever becomes of the answer.
    this.d.db.run('UPDATE site_items SET branch = ?, branch_sha = ? WHERE id = ?', name, next, i.id);
    const r = had ? await this.ask(`/repos/${s.repo}/git/refs/heads/${name}`, { method: 'PATCH', body: { sha: next, force: false } }) : await this.ask(`/repos/${s.repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${name}`, sha: next } });
    if (r.status === 422) throw new Away('The branch on GitHub moved meanwhile.');
    if (r.status !== 200 && r.status !== 201) throw this.no(r);
    return next;
  }
  /** One commit on main, on top of whatever is there by then, and never by force. If main holds exactly these files it was done already, and is not done again. */
  private async toMain(was: Record<string, string>, want: Files, message: string, asked: () => void): Promise<string> {
    const s = this.here(), paths = new Set([...Object.keys(was), ...want.keys()]);
    for (let n = 0; n < 6; n++) {
      const on = await this.mainOf(s), now = await this.there(paths, on.sha);
      if (this.same(now, was, want)) return on.sha;
      asked();
      const next = await this.commit(on, on.sha, this.change(now, was, want), message);
      asked();
      const r = await this.ask(`/repos/${s.repo}/git/refs/heads/${s.main}`, { method: 'PATCH', body: { sha: next, force: false } });
      if (r.status === 200) return next;
      // Somebody was faster. Once more, on top of theirs.
      if (r.status !== 409 && !(r.status === 422 && /fast.?forward/i.test(String(r.json?.message)))) throw this.no(r);
    }
    throw new UserError('Your main branch changes too quickly right now. Try again in a minute.', 409);
  }
  private same(now: Map<string, string>, was: Record<string, string>, want: Files): boolean {
    return [...want].every(([p, f]) => now.get(p) === f.sha) && Object.keys(was).every((p) => want.has(p) || !now.has(p));
  }
  private async mainOf(s: Row): Promise<Commit> {
    const on = await this.branch(s.main);
    if (!on) throw new UserError(`There is no branch called ${s.main} any more. Save the connection once more.`, 409);
    return on;
  }
  private mark(i: Row): string {
    return `[${i.id} r${i.rev}]`;
  }
  private message(i: Row): string {
    return `Square: ${i.title.replace(/\s+/g, ' ').slice(0, 120)} ${this.mark(i)}`;
  }

  // ---- on its way ----
  /** Moves everything on that is on its way, one after another, and comes back until nothing is. After a restart it goes on from what is written down, and looks at GitHub before it does anything again. */
  private step(): Promise<void> {
    this.more = true;
    return (this.running ??= this.steps().finally(() => {
      this.running = null;
      if (this.more && !this.end.signal.aborted) this.d.hub.aside(this.step());
    }));
  }
  private async steps(): Promise<void> {
    while (this.more && !this.end.signal.aborted) {
      this.more = false;
      for (const i of this.d.db.all(`SELECT id FROM site_items WHERE state IN ('sending','publishing','leaving') ORDER BY since`)) await this.move(i.id);
      if (!this.end.signal.aborted) await this.quietly(() => this.tidy());
    }
    if (this.end.signal.aborted || this.timer || !this.moving()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.d.hub.aside(this.step());
    }, this.every);
    this.timer.unref();
  }
  private async move(iid: string): Promise<void> {
    const i = this.row(iid);
    if (!i || !MOVING.includes(i.state)) return;
    try {
      if (!i.landed && Date.now() >= this.rest) await this.land(i);
      const now = this.row(iid);
      if (now?.landed && now.state === i.state) await this.arrive(now);
      else if (now && !now.landed && Date.now() - now.since > WAIT) this.fail(now, 'GitHub did not answer for fifteen minutes, so nobody knows whether it arrived. Try again: it looks there first.');
    } catch (e) {
      if (this.end.signal.aborted || e instanceof Gone) return;
      if (e instanceof Away) this.rest = Date.now() + 6 * this.every;
      else this.fail(this.row(iid), e instanceof UserError ? e.message : 'Something went wrong here. It is in the log.');
      if (!(e instanceof Away) && !(e instanceof UserError)) console.error(`Your website: ${(e as Error).stack ?? e}`);
    }
  }
  /** Brings the commit to GitHub, and writes down that it is there. */
  private async land(i: Row): Promise<void> {
    const { db } = this.d, up = JSON.parse(i.up) as Up[], top = up.at(-1), done = (sha: string, more = '', ...v: (string | number | null)[]) => void db.run(`UPDATE site_items SET landed = ?, since = ?${more} WHERE id = ?`, sha, Date.now(), ...v, i.id);
    const asked = () => {
      const now = this.row(i.id);
      if (!now || now.rev !== i.rev || now.state !== i.state || now.up !== i.up || this.end.signal.aborted) throw new Gone();
      if (i.state !== 'leaving') this.allowed(now);
    };
    if (i.state !== 'leaving') await this.hidden(i);
    if (i.state === 'sending') {
      const to = await this.toBranch(i, asked), now = this.row(i.id);
      // Its words were forgotten in this very moment. Then the branch goes too.
      if (!now || now.state !== i.state || now.rev !== i.rev) db.run(`UPDATE site SET old = json_insert(old, '$[#]', json_object('branch', ?, 'sha', ?))`, branchOf(i.slug), to);
      else done(to);
    } else if (i.state === 'publishing') {
      const w = this.words(i), want = this.filesOf(i.id, w), to = await this.toMain(top?.files ?? {}, want, this.message(i), asked), next: Up = { ...w, files: Object.fromEntries([...want].map(([p, f]) => [p, f.sha])) };
      done(to, ', up = ?', JSON.stringify(top?.rev === i.rev ? up : [...up, next]));
    } else {
      const rest = this.under(up), under = rest.at(-1), want: Files = new Map([...Object.entries(under?.files ?? {}).map(([p, x]) => [p, { sha: x }] as const), ...this.nameFile(i.id, under?.body.names)]);
      done(await this.toMain(top?.files ?? {}, want, `Square: take back ${(top?.title ?? i.title).replace(/\s+/g, ' ').slice(0, 120)} [${i.id} r${top?.rev ?? i.rev} back]`, asked), ', up = ?', JSON.stringify(rest));
    }
    this.d.bus.emit('site');
  }
  /** What stays when the newest version is taken back. A vote that is over, or whose names were shown, does not become a blind one again: then the page goes. */
  private under(up: Up[]): Up[] {
    const stage = up.at(-1)?.body.doc?.kind === 'test' ? up.at(-1)!.body.doc!.state : null;
    return stage ? up.slice(0, up.slice(0, -1).findLastIndex((u) => u.body.doc?.state === stage) + 1) : up.slice(0, -1);
  }
  /** Who is who lies in the repository from the first preview on. In a public one everybody could read it before the vote. */
  private async hidden(i: Row): Promise<void> {
    const b = JSON.parse(i.body) as Body;
    if (!b.names || b.doc?.state !== 'open') return;
    const r = await this.ask(`/repos/${this.here().repo}`);
    if (r.status !== 200) throw this.no(r);
    if (r.json?.private === false) throw new UserError('The repository of your site is public, so everybody could read who is who there before the vote. Make it private on GitHub first.', 409);
  }
  /** Is it really there? Only the site itself can say so. */
  private async arrive(i: Row): Promise<void> {
    const s = this.here(), { db } = this.d, top = this.top(i), sending = i.state === 'sending', said = await this.says(sending ? this.previewOf(s, i) : s.address), is = said?.items.find((x) => x.id === i.id) as { rev: number; url?: unknown } | undefined;
    if (this.row(i.id)?.state !== i.state) return;
    if (said && !sending) db.run('UPDATE site SET speaks = 1');
    if (!said || (is?.rev ?? null) !== (i.state === 'leaving' ? (top?.rev ?? null) : i.rev)) {
      if (Date.now() - i.since > WAIT) this.fail(i, sending ? 'Its preview did not show it after fifteen minutes. The build may have failed, so look where your site is hosted. If your previews ask for a sign-in, the Square cannot see them.'
        : i.state === 'publishing' ? 'It is on GitHub, but your site did not show it after fifteen minutes. The build may have failed, so look where your site is hosted. Then try again, or take it back.'
          : 'It is gone from GitHub, but your site still shows it after fifteen minutes. The build may have failed, so look where your site is hosted.');
      return;
    }
    // A site may say where the page is. Only a place on itself counts.
    const path = typeof is?.url === 'string' && /^\/(?![/\\])[^\s"<>\\]{0,300}$/.test(is.url) ? is.url : null;
    db.tx(() => {
      db.run(`UPDATE site_items SET state = ?, at = NULL, landed = NULL, path = COALESCE(?, path), seen = CASE WHEN ? THEN rev ELSE seen END, published_at = CASE WHEN ? THEN NULL ELSE published_at END, error = NULL, updated_at = ? WHERE id = ?`, sending ? 'preview' : i.state === 'publishing' ? 'live' : 'back', path, +sending, +(i.state === 'leaving' && !top), Date.now(), i.id);
      if (!sending) this.leave(i);
      if (i.kind === 'test' && !sending) this.d.tests.lived(i.id, (JSON.parse(this.row(i.id)!.up) as Up[]).at(-1)?.body.doc?.state);
      if (i.state === 'leaving' && !top) this.forget(i.id);
    });
    this.sweep(i.id);
    this.d.bus.emit('site');
  }
  /** Nothing of it is on the site any more. If it holds words the owner forgot, nothing keeps it here either. */
  private forget(iid: string): void {
    const i = this.row(iid);
    if (!i || this.top(i) || !this.forgotten(i)) return;
    this.leave(i);
    this.d.db.run('DELETE FROM site_items WHERE id = ?', iid);
    this.d.db.run('INSERT OR IGNORE INTO bank_erased(hash, at) VALUES(?, ?)', `x:${sha(`site:${iid}`)}`, Date.now());
  }
  private fail(i: Row | undefined, why: string): void {
    if (!i || !MOVING.includes(i.state)) return;
    this.d.db.run(`UPDATE site_items SET state = 'failed', at = state, error = ?, published_at = CASE WHEN up = '[]' AND state = 'publishing' THEN NULL ELSE published_at END, updated_at = ? WHERE id = ?`, why, Date.now(), i.id);
    this.forget(i.id);
    this.sweep(i.id);
    this.d.bus.emit('site');
  }
  /** Branches that nobody needs. One that somebody else went on with stays. */
  private async tidy(): Promise<void> {
    const s = this.site();
    if (!s || !this.secrets.get(KEY)) return;
    for (const x of JSON.parse(s.old) as { branch: string; sha: string }[]) {
      if (!this.d.db.get('SELECT 1 x FROM site_items WHERE branch = ?', x.branch)) {
        const r = await this.ask(`/repos/${s.repo}/git/ref/heads/${x.branch}`);
        if (r.status === 200 && r.json?.object?.sha === x.sha) await this.ask(`/repos/${s.repo}/git/refs/heads/${x.branch}`, { method: 'DELETE' });
      }
      const now = this.site();
      if (now) this.d.db.run('UPDATE site SET old = ?', JSON.stringify((JSON.parse(now.old) as { sha: string }[]).filter((y) => y.sha !== x.sha)));
    }
  }

  // ---- what is really there ----
  private async says(base: string): Promise<SquareJson | null> {
    const live = this.site()?.address, r = await this.fetch(`${base}/square.json`, { redirect: 'manual', signal: this.signal(), headers: { accept: 'application/json', 'cache-control': 'no-cache', 'user-agent': 'TensorSquare' } }).catch(() => null);
    if (this.end.signal.aborted) throw new Gone();
    if (r?.status !== 200) return null;
    try {
      const { loops, ...j } = JSON.parse(await read(r, 2 * MB)) as SquareJson, now = JSON.stringify(cuts(loops));
      if (squareJsonProblem(j)) return null;
      // A preview may know this before the live site does, so only the live one takes it back. An answer that comes after the address was changed is about another site.
      if (this.site()?.address === live && (now !== 'null' || base === live) && now !== (this.d.marks.get('site-loops') ?? 'null')) {
        this.d.marks.set('site-loops', now);
        this.d.bus.emit('site');
      }
      return j;
    } catch {
      return null;
    }
  }
  /** What the live site shows of what should be there. */
  async look(): Promise<void> {
    const s = this.site(), { db } = this.d;
    if (!s) return;
    const said = await this.says(s.address), was = JSON.stringify(this.view());
    if (this.site()?.address !== s.address) return;
    db.run('UPDATE site SET speaks = ?', +!!said);
    if (said) for (const i of db.all(`SELECT * FROM site_items WHERE state = 'live'`)) {
      const there = said.items.find((x) => x.id === i.id)?.rev === this.top(i)?.rev;
      if (there ? i.error === HIDDEN : !i.error) db.run('UPDATE site_items SET error = ? WHERE id = ?', there ? null : HIDDEN, i.id);
    }
    if (JSON.stringify(this.view()) !== was) this.d.bus.emit('site');
  }
  /** What the Square has on main, read again: when the site is connected, and after a backup was put back. A page this copy does not know becomes one here. Nothing is written there. */
  private async adopt(): Promise<void> {
    const s = this.here(), { db } = this.d, as = (i: Row) => `${i.rev} ${i.state} ${i.up}`, before = new Map(db.all('SELECT * FROM site_items').map((i) => [i.id as string, as(i)])), on = await this.mainOf(s), found = new Map<string, Up>(), local = db.all('SELECT * FROM site_items').flatMap((i) => (JSON.parse(i.up) as Up[]).map((u) => ({ id: i.id as string, u })));
    let broken: string | null = null;
    // Without the names nothing can be said about the tests. Everything else is still learned.
    const top = await this.folder(DATA, on.sha), who = await this.reveals(top.get(REVEALS)).catch((e: unknown) => {
      if (!(e instanceof UserError)) throw e;
      broken = e.message;
      return {} as Record<string, Names>;
    }), board = pathOf('board', '');
    for (const [path, x] of [...(await Promise.all(Object.values(FOLDERS).map((f) => this.folder(`${DATA}/${f}`, on.sha)))).flatMap((m) => [...m]), ...(top.has(board) ? [[board, top.get(board)!] as const] : [])]) {
      if (!path.endsWith('.json') || (broken && path.startsWith(`${DATA}/${FOLDERS.test}/`))) continue;
      const known = local.find((l) => l.u.files[path] === x);
      let page: Item | null = known ? this.pageOf(known.id, known.u) : null;
      if (!page) {
        const r = await this.ask(`/repos/${s.repo}/git/blobs/${x}`);
        try {
          page = JSON.parse(Buffer.from(String(r.json?.content ?? ''), 'base64').toString('utf8'));
        } catch { /* not a file of ours */ }
        if (!page || problem(path.slice(DATA.length + 1), page)) continue;
      }
      const pictures = Object.fromEntries([...(await this.folder(`${PICTURES}/${page.slug}`, on.sha))].map(([p, y]) => [p.slice(p.lastIndexOf('/') + 1), { sha: y, ...(known?.u.body.pictures[p.slice(p.lastIndexOf('/') + 1)]?.sha === y ? { file: known.u.body.pictures[p.slice(p.lastIndexOf('/') + 1)]!.file } : {}) }]));
      const n = page.kind === 'test' ? who[page.id] : undefined, names = n ? { A: n.A, B: n.B } : undefined;
      const body: Body = page.kind === 'page' ? { summary: page.summary, markdown: page.markdown, media: page.media, section: page.section, pictures }
        : { summary: known?.u.body.summary ?? (page.kind === 'test' ? page.question : page.kind === 'episode' ? page.summary : ''), markdown: '', media: [], section: 'tests', pictures, doc: Object.fromEntries(Object.entries(page).filter(([k]) => !COMMON.includes(k))) as Doc, ...(names ? { names } : {}) };
      found.set(page.id, { rev: page.rev, title: page.title, slug: page.slug, published: Date.parse(page.published), body, files: { [path]: x, ...Object.fromEntries(this.nameFile(page.id, names).map(([p, f]) => [p, f.sha])), ...Object.fromEntries(Object.entries(pictures).map(([n, y]) => [`${PICTURES}/${page.slug}/${n}`, y.sha])) } });
    }
    db.tx(() => {
      const now = Date.now(), names = (u?: Up) => JSON.stringify(Object.entries(u?.files ?? {}).sort());
      for (const i of db.all('SELECT * FROM site_items')) {
        // Something was done with it while this was read. Then this is older than what is known.
        if (MOVING.includes(i.state) || before.get(i.id) !== as(i) || (broken && i.kind === 'test')) {
          found.delete(i.id);
          if (broken && i.kind === 'test' && !MOVING.includes(i.state)) db.run('UPDATE site_items SET error = ? WHERE id = ?', broken, i.id);
          continue;
        }
        const f = found.get(i.id), up = JSON.parse(i.up) as Up[], at = up.findIndex((u) => names(u) === names(f));
        found.delete(i.id);
        if (f && at >= 0 && at === up.length - 1) continue;
        if (!f) {
          if (up.length) db.run(`UPDATE site_items SET up = '[]', published_at = NULL, state = CASE state WHEN 'live' THEN 'back' ELSE state END WHERE id = ?`, i.id);
          this.forget(i.id);
          continue;
        }
        const own = JSON.stringify([i.title, i.slug, i.body]), its = JSON.stringify([f.title, f.slug, JSON.stringify(f.body)]), next = JSON.stringify(at >= 0 ? up.slice(0, at + 1) : [f]);
        // The words here were the ones on the site, so they are again. Words that were still being worked on stay, as a newer version than the one there.
        if (i.state === 'live' || (own === its && i.rev === f.rev)) db.run(`UPDATE OR IGNORE site_items SET up = ?, title = ?, slug = ?, body = ?, rev = MAX(rev, ?), piece_rev = CASE WHEN ? THEN piece_rev END, state = 'live', at = NULL, error = NULL, published_at = ?, updated_at = ? WHERE id = ?`, next, f.title, f.slug, JSON.stringify(f.body), f.rev, +(own === its), f.published, now, i.id);
        else db.run(`UPDATE site_items SET up = ?, state = CASE WHEN rev > ? AND state != 'failed' THEN state ELSE 'draft' END, error = CASE state WHEN 'failed' THEN NULL ELSE error END, at = NULL, rev = MAX(rev, ? + 1), published_at = ?, updated_at = ? WHERE id = ?`, next, f.rev, f.rev, f.published, now, i.id);
      }
      for (const [iid, f] of found) db.run(`INSERT OR IGNORE INTO site_items(id, kind, slug, rev, title, body, state, up, wrote, since, published_at, created_at, updated_at) VALUES(?,?,?,?,?,?,'live',?,?,?,?,?,?)`, iid, f.body.doc?.kind ?? 'page', f.slug, f.rev, f.title, JSON.stringify(f.body), JSON.stringify([f]), f.published, now, f.published, now, now);
      for (const i of db.all(`SELECT * FROM site_items WHERE state = 'live'`)) if (this.forgotten(i)) db.run('UPDATE site_items SET error = ? WHERE id = ?', STILL_UP, i.id);
      db.run('UPDATE site SET again = 0');
      // A test that was put back from before knows again how far it came.
      for (const i of db.all(`SELECT id, up FROM site_items WHERE kind = 'test'`)) this.d.tests.lived(i.id, (JSON.parse(i.up) as Up[]).at(-1)?.body.doc?.state);
    });
    this.d.bus.emit('site');
  }

  // ---- the mailbox ----
  /** Fetches what visitors wrote. The site hears that it arrived only after it is kept here for good, so a lost answer costs nothing: the same message comes again, and is known by its name. */
  async collect(): Promise<{ got: number }> {
    this.here();
    this.mail ??= this.fetchMail().finally(() => (this.mail = null));
    return this.mail.catch((e) => {
      throw e instanceof Away ? new UserError(e.message, 502) : e instanceof Gone ? new UserError('The key or the address changed meanwhile. Try again.', 409) : e;
    });
  }
  private async fetchMail(): Promise<{ got: number }> {
    const key = this.secrets.get<string>(MAIL), { db, hear } = this.d, at = this.here().address as string;
    if (!key) throw new UserError('Make the key for the mailbox first.', 409);
    const call = async (path: string, o: Partial<Ask> = {}) => {
      // The key goes to this address and never on to another one.
      const r = await this.fetch(`${at}/api/square/${path}`, { redirect: 'manual', signal: this.signal(), ...o, headers: { accept: 'application/json', 'user-agent': 'TensorSquare', authorization: `Bearer ${key}`, ...o.headers } }).catch(() => null);
      if (this.end.signal.aborted || this.secrets.get(MAIL) !== key || this.site()?.address !== at) throw new Gone();
      // "Not connected" from a site that took the key before is a site that has a bad moment.
      if (!r || (r.status >= 500 && (r.status !== 503 || !!this.site()?.mail_ok))) throw new Away('Your site did not answer. What people wrote waits there.');
      return r;
    };
    let got = 0;
    // From the first one that is still there: what arrived earlier was deleted by the site, and if it was not, it is known here.
    for (let after = 0, n = 0; n < 100; n++) {
      const r = await call(`mail?after=${after}`);
      if (r.status !== 200) {
        // A key that was just made is not in the site yet. That is no trouble. One that worked and does not any more is.
        db.run('UPDATE site SET trouble = CASE WHEN mail_ok = 1 OR trouble IS NOT NULL THEN ? END, mail_ok = 0', r.status >= 300 && r.status < 400 ? 'Your site sends the mailbox on to another address. Connect it with that one.' : 'Your site does not take the key for the mailbox any more. Make a new one.');
        this.d.bus.emit('site');
        return { got };
      }
      let m: Mail;
      try {
        m = JSON.parse(await read(r, 10 * MB));
      } catch {
        throw new Away('Your site sent something that cannot be read. What people wrote waits there.');
      }
      const no = mailProblem(m);
      if (no) throw new UserError(`The mailbox of your site does not fit the agreement. ${no}`, 502);
      db.tx(() => {
        for (const l of m.mail) if (hear.fromSite(l)) got++;
        for (const { id: about, ...v } of m.votes) db.run('UPDATE site_items SET votes = ?, votes_at = ? WHERE id = ?', JSON.stringify(v), Date.now(), about);
        db.run('UPDATE site SET mail_ok = 1, trouble = NULL, mail_at = ?, signups = COALESCE(?, signups)', Date.now(), m.signups);
      });
      const last = m.mail.at(-1)?.seq;
      if (last) await call('mail/done', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ upto: last }) });
      if (!m.more || !last) break;
      after = last;
    }
    this.d.bus.emit('site');
    return { got };
  }

  // ---- the clock ----
  /** Something that is tried again by itself. It says nothing when it did not work this time. */
  private async quietly(work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (e) {
      if (!this.end.signal.aborted && !(e instanceof Away) && !(e instanceof Gone) && !(e instanceof UserError)) console.error(`Your website: ${(e as Error).stack ?? e}`);
    }
  }
  async tick(now = Date.now()): Promise<void> {
    const s = this.site(), key = !!this.secrets.get(KEY), { db } = this.d;
    if (!s) return;
    if (s.again && key) await this.quietly(() => this.adopt());
    await this.quietly(() => this.step());
    await this.quietly(() => this.look());
    // A key has an end. It is said on the day, and not when the owner wants to publish.
    if (key && now - this.keyAt > 6 * 3_600_000) await this.quietly(async () => {
      if ((await this.ask(`/repos/${s.repo}`)).status === 200) db.run('UPDATE site SET key_error = NULL');
      this.keyAt = now;
    });
    if (!this.secrets.get(MAIL)) return;
    await this.quietly(() => this.collect());
    const m = this.site();
    if (m?.mail_ok && m.mail_at && Date.now() - m.mail_at > 6 * 3_600_000 && !m.trouble) (db.run('UPDATE site SET trouble = ?', 'The mailbox of your site has not answered for hours. What people wrote waits there.'), this.d.bus.emit('site'));
  }
}
