// Shared by the tests about the website: GitHub and the site are stand-ins in memory; the mailbox is the one from the kit. Made-up data only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { alias, squareJson } from '../site-kit/shape.ts';
import { answer, localDb } from '../site-kit/try.ts';
import type { Secrets } from '../src/secrets.ts';
import { repair } from '../src/square/repair.ts';
import { Site } from '../src/square/site.ts';
import { KEY, shop, until } from './square-parts.ts';

export const REPO = 'example/site', TOKEN = `github_pat_${'a'.repeat(30)}`, LIVE = 'https://site.example', PREVIEW = 'https://{branch}.site.example';
export const FILE = 'src/data/square/pages', gitName = (type: string, b: Buffer) => createHash('sha1').update(`${type} ${b.length}\0`).update(b).digest('hex');
type Tree = Map<string, string>;

/** A repository in memory that answers like GitHub's Git Data API, as far as the Square asks it. */
export class FakeHub {
  blobs = new Map<string, Buffer>();
  trees = new Map<string, Tree>();
  commits = new Map<string, { tree: string; parents: string[]; message: string }>();
  refs = new Map<string, string>();
  /** Every change of a branch that went through. */
  moves: string[] = [];
  asked: string[] = [];
  others: object[] = [];
  mayWrite = true;
  /** Called for each request before and after it was done. What it gives back is the answer, or the lost one. */
  before: (m: string, p: string, body: any) => Response | Error | void | Promise<Response | Error | void> = () => undefined;
  after: (m: string, p: string, body: any) => Response | Error | void | Promise<Response | Error | void> = () => undefined;
  constructor() {
    this.push('main', { 'package.json': '{}', 'src/pages/index.astro': '<h1>Hello</h1>' }, 'The site');
  }
  blob(b: Buffer): string {
    const x = gitName('blob', b);
    this.blobs.set(x, b);
    return x;
  }
  tree(t: Tree): string {
    const x = gitName('tree', Buffer.from(JSON.stringify([...t].sort())));
    this.trees.set(x, t);
    return x;
  }
  at(ref: string): Tree {
    return this.trees.get(this.commits.get(this.refs.get(ref) ?? ref)!.tree)!;
  }
  files(ref = 'main'): Record<string, string> {
    return Object.fromEntries([...this.at(ref)].map(([p, x]) => [p, this.blobs.get(x)!.toString('utf8')]));
  }
  /** Somebody else works in the repository. */
  push(ref: string, files: Record<string, string | null>, message = 'Something else'): string {
    const was = this.refs.get(ref), t: Tree = was ? new Map(this.at(ref)) : new Map();
    for (const [p, c] of Object.entries(files)) c === null ? t.delete(p) : t.set(p, this.blob(Buffer.from(c)));
    const x = this.commit(this.tree(t), was ? [was] : [], message);
    this.refs.set(ref, x);
    return x;
  }
  commit(tree: string, parents: string[], message: string): string {
    const x = gitName('commit', Buffer.from(JSON.stringify([tree, parents, message, this.commits.size])));
    this.commits.set(x, { tree, parents, message });
    return x;
  }
  log(ref = 'main'): string[] {
    const out: string[] = [];
    for (let x: string | undefined = this.refs.get(ref); x; x = this.commits.get(x)!.parents[0]) out.push(this.commits.get(x)!.message);
    return out;
  }
  private isUnder(x: string, of: string): boolean {
    return x === of || this.commits.get(of)!.parents.some((p) => this.isUnder(x, p));
  }
  async answer(url: URL, o: any): Promise<Response> {
    const m = o.method ?? 'GET', p = url.pathname, body = o.body ? JSON.parse(o.body) : null, say = (status: number, j: unknown = {}) => new Response(JSON.stringify(j), { status });
    this.asked.push(`${m} ${p}`);
    if (o.headers.authorization !== `Bearer ${TOKEN}`) return say(401, { message: 'Bad credentials' });
    const first = await this.before(m, p, body);
    if (first instanceof Error) throw first;
    if (first) return first;
    const done = this.do(m, p, url, body, say), last = await this.after(m, p, body);
    if (last instanceof Error) throw last;
    return last ?? done;
  }
  private do(m: string, p: string, url: URL, body: any, say: (s: number, j?: unknown) => Response): Response {
    if (p === '/user/repos') return say(200, [{ full_name: 'Example/Site', private: true }, ...this.others]);
    const q = p.replace(`/repos/${REPO}`, '');
    if (q === p) return say(404, { message: 'Not Found' });
    if (q === '') return say(200, { full_name: 'Example/Site', default_branch: 'main' });
    const ref = /^\/git\/refs?\/heads\/(.+)$/.exec(q)?.[1];
    if (m === 'GET') {
      if (ref) return this.refs.has(ref) ? say(200, { ref: `refs/heads/${ref}`, object: { sha: this.refs.get(ref) } }) : say(404);
      const c = /^\/git\/commits\/(\w+)$/.exec(q)?.[1], b = /^\/git\/blobs\/(\w+)$/.exec(q)?.[1], dir = /^\/contents\/(.+)$/.exec(q)?.[1];
      if (c) return say(200, { sha: c, message: this.commits.get(c)!.message, tree: { sha: this.commits.get(c)!.tree } });
      if (b) return say(200, { content: this.blobs.get(b)!.toString('base64').replace(/.{60}/g, '$&\n'), encoding: 'base64' });
      if (dir) {
        const in_ = [...this.at(url.searchParams.get('ref')!)].filter(([f]) => f.startsWith(`${dir}/`)), files = in_.filter(([f]) => !f.slice(dir.length + 1).includes('/')).map(([f, x]) => ({ type: 'file', path: f, sha: x }));
        return in_.length ? say(200, [...files, { type: 'dir', path: `${dir}/more`, sha: 'x' }]) : say(404);
      }
      return say(404);
    }
    if (!this.mayWrite) return say(403, { message: 'Resource not accessible by personal access token' });
    if (q === '/git/blobs') return say(201, { sha: this.blob(Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8')) });
    if (q === '/git/trees') {
      const t: Tree = new Map(this.trees.get(body.base_tree)!);
      for (const e of body.tree) {
        if (e.sha === null ? !t.delete(e.path) : !this.blobs.has(e.sha)) return say(422, { message: 'GitRPC::BadObjectState' });
        if (e.sha !== null) t.set(e.path, e.sha);
      }
      return say(201, { sha: this.tree(t) });
    }
    if (q === '/git/commits') return say(201, { sha: this.commit(body.tree, body.parents, body.message) });
    if (q === '/git/refs') {
      const name = body.ref.replace('refs/heads/', '');
      if (this.refs.has(name)) return say(422, { message: 'Reference already exists' });
      this.refs.set(name, body.sha);
      this.moves.push(name);
      return say(201, { object: { sha: body.sha } });
    }
    if (ref && m === 'PATCH') {
      assert.equal(body.force, false, 'never by force');
      if (!this.isUnder(this.refs.get(ref)!, body.sha)) return say(422, { message: 'Update is not a fast forward' });
      this.refs.set(ref, body.sha);
      this.moves.push(ref);
      return say(200, {});
    }
    if (ref && m === 'DELETE') return this.refs.delete(ref) ? new Response(null, { status: 204 }) : say(422);
    return say(404);
  }
}
/** What the site's build finds on a branch, by its path under src/data/square. */
export const filesOf = (hub: FakeHub, ref: string): Record<string, unknown> => Object.fromEntries(Object.entries(hub.files(ref)).filter(([p]) => p.startsWith('src/data/square/')).map(([p, c]) => [p.slice(16), JSON.parse(c)]));
/** The square.json the site would build from a branch. Null when there is no such branch. */
export const built = (hub: FakeHub, ref: string) => (hub.refs.has(ref) ? squareJson(filesOf(hub, ref), hub.refs.get(ref)!) : null);

/** A picture of one point, as a browser would draw it. */
export const png = (() => {
  const crc = (b: Buffer) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); } return ~c >>> 0; };
  const part = (type: string, d: Buffer) => { const b = Buffer.concat([Buffer.from(type), d]), n = Buffer.alloc(4), s = Buffer.alloc(4); n.writeUInt32BE(d.length); s.writeUInt32BE(crc(b)); return Buffer.concat([n, b, s]); };
  return (shade: number) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), part('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])), part('IDAT', deflateSync(Buffer.from([0, shade]))), part('IEND', Buffer.alloc(0))]).toString('base64');
})();

/** A Square with a website. `site.up`: does it answer. `site.path`: it says where its pages are. `site.shows` stands in for a build. */
export async function web(t: any, o: { connect?: boolean; every?: number } = {}) {
  const s = await shop(t, { demo: false }), p = s.p as typeof s.p & { secrets: Secrets }, hub = new FakeHub(), box = localDb(), errors: string[] = [];
  const site = { up: true, builds: true, path: false, loops: null as null | object, key: '' as string, frozen: null as any, mail: null as null | ((r: Request) => Response | Error | void | Promise<Response | Error | void>), asked: [] as string[] };
  const real = console.error;
  console.error = (...a: any[]) => void errors.push(a.join(' '));
  t.after(() => { console.error = real; assert.deepEqual(errors, [], 'nothing went to the log'); });
  const reach = (x: Site) => {
    x.every = o.every ?? 15;
    x.fetch = (url, init: any) => new Promise((ok, no) => {
      init.signal.addEventListener('abort', () => no(new Error('aborted')));
      void talk(url, init).then(ok, no);
    });
    const talk = async (url: string, init: any): Promise<Response> => {
      const u = new URL(url);
      if (init.signal.aborted) throw new Error('aborted');
      if (u.hostname === 'api.github.com') return hub.answer(u, init);
      site.asked.push(url);
      if (!site.up) throw new Error('no answer');
      if (u.pathname === '/square.json') {
        const branch = u.origin === LIVE ? 'main' : [...hub.refs.keys()].find((b) => `https://${alias(b)}.site.example` === u.origin);
        const j = site.frozen && branch === 'main' ? site.frozen : site.builds && branch ? built(hub, branch) : null;
        if (j && site.loops) Object.assign(j, { loops: site.loops });
        return j ? Response.json(site.path ? { ...j, items: j.items.map((i: any) => ({ ...i, url: `/news/${i.id}` })) } : j) : new Response('Not found', { status: 404 });
      }
      assert.equal(init.redirect, 'manual', 'the key goes to nobody else');
      const r = new Request(url, init), lost = await site.mail?.(r.clone());
      if (lost instanceof Error) throw lost;
      return lost ?? answer(r, { MAIL_DB: box, SQUARE_KEY: site.key }, filesOf(hub, 'main'));
    };
    return x;
  };
  reach(p.site);
  /** The app stops in the middle of it, and starts again on the same data. */
  const restart = () => {
    p.site.stop();
    p.site = reach(new Site(p, p.secrets));
    repair(p.db);
  };
  const connect = (x: object = {}) => s.post('site/connect', { repo: 'Example/Site', address: LIVE, preview: PREVIEW, key: TOKEN, ...x });
  if (o.connect !== false) assert.equal((await connect()).status, 200);
  /** One draft in Share, checked and ready. */
  const draft = (kind = 'post', m: object = {}) => {
    const words = 'The shop sends a single receipt now.', all = { title: 'A single receipt', text: words, ...(kind === 'article' ? { headline: 'A single receipt for each sale', markdown: `# A single receipt for each sale\n\n${words} It used to send more.\n\n## Why\n\nSome timers ran at once.` } : kind === 'graphic' ? { svg: '<svg viewBox="0 0 10 10"><text>A receipt</text></svg>', alt: 'A drawing of a receipt.' } : kind === 'video' ? { script: words, beats: [{ act: 'say', line: 'It was wrong', small: '', text: '', secs: 3 }, { act: 'happy', line: 'Now it works', small: '', text: '', secs: 3 }] } : {}), sources: [], guessed: [], material: [], ...m };
    const d = p.share.fromAgent(kind as any, all, { actor: 'conn:agent', name: 'Agent' }, KEY);
    return kind === 'video' ? d : p.share.pick(d.id, d.rev);
  };
  const item = (id: string) => p.site.view().items.find((i: any) => i.id === id) as any, at = (id: string, state: string) => until(() => {
    const i = item(id);
    if (state !== 'failed' && i?.state === 'failed') throw new Error(i.error);
    return i?.state === state;
  });
  const make = async (kind = 'post', m: object = {}) => {
    const d = draft(kind, m), r = await s.post('site/page', { piece: d.id, ...(kind === 'graphic' ? { rev: d.rev, picture: png(0) } : {}) });
    assert.equal(r.status, 200, r.error);
    return { ...r, piece: d };
  };
  /** One press on what is there now. */
  const press = (what: string, id: string, more: object = {}) => s.post(`site/${what}`, { id, rev: item(id).rev, ...more });
  const go = async (what: string, id: string, state: string) => {
    const r = await press(what, id);
    assert.equal(r.status, 200, r.error);
    await at(id, state);
    return item(id);
  };
  const live = async (kind = 'post', m: object = {}) => {
    const x = await make(kind, m);
    await go('send', x.id, 'preview');
    return { ...(await go('publish', x.id, 'live')), piece: x.piece };
  };
  /** What a visitor's browser asks the site. */
  const reachSite = (r: Request) => answer(r, { MAIL_DB: box, SQUARE_KEY: site.key }, filesOf(hub, 'main') as any);
  return { ...s, p, hub, site, box, reachSite, connect, draft, item, at, make, press, go, live, restart, reach, errors };
}
