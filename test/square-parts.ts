// Shared by the Square's tests: a stand-in T3 Code, the real app, one owner browser. Made-up data only.
import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { FakeT3 } from '../src/demo/fake-t3.ts';
import { serve } from '../src/main.ts';
import { createPairingCode } from '../src/pairing.ts';

export const KEY = 'example.com/shop';
export const DAY = 86_400_000;
// Nothing in a test leaves this computer. A page on the web cannot be found from here, so a test never waits for one, and never hangs on how fast it is.
dns.lookup = (async () => []) as unknown as typeof dns.lookup;

export const AGENT = { actor: 'conn:agent', name: 'Agent' };
export async function shop(t: TestContext, o: { botPort?: number; connect?: boolean; demo?: boolean; home?: string; claude?: string; codex?: string; updating?: object } = {}) {
  process.env.CODEX_HOME = path.join(os.tmpdir(), 'no-codex-here');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'square-test-')), t3 = await new FakeT3().start();
  t3.work = 0;
  t3.projects.push({ id: 'p1', title: 'Shop', workspaceRoot: '/home/example/shop', repositoryIdentity: { canonicalKey: KEY }, env: t3.environmentId });
  const s = await serve({ dataDir, port: 0, botPort: o.botPort ?? 0, publicOrigin: 'https://square.example', demo: o.demo ?? true, home: o.home, claude: o.claude, codex: o.codex, updating: o.updating, prepare: (p: any) => {
    if (o.connect === false) return;
    p.secrets.set('t3', [{ id: t3.environmentId, base: t3.base, token: t3.token, expiresAt: Date.now() + DAY }]);
    p.db.run(`INSERT INTO machines(id, label, status, last_ok) VALUES(?, 'Laptop', 'ok', ?)`, t3.environmentId, Date.now());
  } });
  t.after(async () => {
    await s.stop();
    t3.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const p = s.parts, base = `http://127.0.0.1:${s.port}`, sync = p.hub.sync.bind(p.hub);
  // A look at T3 Code that began before what a test just did there does not know of it yet. So a test waits for the next one.
  p.hub.sync = async () => {
    await (p.hub as any).busy;
    return sync();
  };
  if (o.connect !== false) {
    // On a very busy computer the first look can lose its connection. The app looks again later, and so does this.
    for (let n = 0; n < 10 && !p.bank.projects().some((x: any) => x.key === KEY); n++) await p.hub.sync();
    p.bank.updateProject(KEY, { shareable: true });
  }
  const pair = async () => {
    const r = await fetch(`${base}/api/pair`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ code: createPairingCode(p.db).code, name: 'Test' }) });
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  const cookie = await pair();
  const get = async (x: string) => (await fetch(`${base}/api/${x}`, { headers: { cookie } })).json() as Promise<any>;
  /** Presses a button. What the screen always says along, the version it shows or the list it showed, is looked up here unless the test says it. */
  const post = async (x: string, body: any = {}, headers: Record<string, string> = {}) => {
    let b = body;
    if (x === 'bank/forget' && b.seen === undefined) b = { seen: (await get(`forgets?${b.fact ? `fact=${b.fact}` : `evidence=${b.evidence}`}`)).seen, ...b };
    if (/^(share|night)\//.test(x) && b.id && !('rev' in b && 'takes' in b)) {
      const v = await get(`${x.startsWith('night') ? 'episode' : 'piece'}?id=${b.id}`);
      if (v.rev) b = { rev: v.rev, takes: v.takes, ...b };
    }
    if (/^loop\/(queue|unqueue|try|keep|later|no|back|again|shipped|stop|tell|end|place)$/.test(x) && b.id && b.seen === undefined && (x !== 'loop/place' || b.what === 'idea')) b = { seen: (await get(`idea?id=${b.id}`)).seen ?? 'gone', ...b };
    if (x === 'loop/place' && b.aim && b.aimRev === undefined) b = { aimRev: (await get('loop')).aims.find((a: any) => a.id === b.aim)?.rev, ...b };
    if (x === 'loop/now' && b.queue === undefined) b = { queue: (await get('loop')).queueSeen, ...b };
    if ((/^loop\/(remember|skip)$/.test(x) || (x === 'loop/place' && b.what === 'finding')) && b.seen === undefined) { const l = await get('loop'); b = { seen: [...l.news, ...l.old].find((f: any) => f.lid === b.id && f.n === b.n)?.seen ?? l.looks.find((l: any) => l.id === b.id)?.findings[b.n]?.seen ?? 'gone', ...b }; }
    const r = await fetch(`${base}/api/${x}`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json', ...headers }, body: JSON.stringify(b) });
    return { ...(await r.json() as any), status: r.status };
  };
  /** One finished piece of work, already read into the Square. */
  const work = async (title = 'Fix the double receipt', said = 'Two receipts went out for one sale. 14 old cases were checked and all of them send one receipt.') => {
    const th = t3.add({ title, projectId: 'p1', status: 'completed' }, [['you', 'Find out why.'], ['agent', said]]);
    await p.hub.sync();
    return th;
  };
  return { t3, p, s, base, cookie, get, post, work, dataDir };
}
export const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits for something to be so, on a slow machine too. */
export const until = async (ok: () => unknown, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await nap(20)) if (ok()) return;
  throw new Error('It never happened.');
};
