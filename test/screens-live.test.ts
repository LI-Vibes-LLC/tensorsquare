// The page and the server together: what it brings, what it asks for later, what it hears, and what it leaves alone. The real server, the real page, a small stand-in for the browser. Made-up data only.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { body, El, g, later, send } from './browser.ts';
import { shop } from './square-parts.ts';

const real = globalThis.fetch, asked: string[] = [], open: Set<{ close(): void }> = new Set(), lines: string[] = [];
let base = '', cookie = '';
g.fetch = (url: string, o: any = {}) => {
  if (!String(url).startsWith('/')) return real(url, o);
  asked.push(String(url).slice(5));
  return real(`${base}${url}`, { ...o, headers: { ...o.headers, cookie, origin: base } });
};
/** Listens to the real server, as a browser does. */
g.EventSource = class {
  onmessage: (e: { data: string; lastEventId: string }) => void = () => undefined;
  onopen = () => undefined;
  private readonly stop = new AbortController();
  constructor(url: string) {
    lines.push(url);
    open.add(this);
    void (async () => {
      const r = await real(`${base}${url}`, { headers: { cookie }, signal: this.stop.signal });
      this.onopen();
      let s = '';
      for await (const c of r.body as any) {
        s += Buffer.from(c).toString();
        for (let i = s.indexOf('\n\n'); i >= 0; s = s.slice(i + 2), i = s.indexOf('\n\n')) { const m = /^(?:id: (.*)\n)?data: (.*)$/.exec(s.slice(0, i)); if (m) this.onmessage({ data: m[2]!, lastEventId: m[1] ?? '' }); }
      }
    })().catch(() => undefined);
  }
  close() { open.delete(this); this.stop.abort(); }
};
// Half a minute out of sight is a moment here.
g.setTimeout = (f: () => void, ms = 0) => { const t = later(f, ms === 30_000 ? 30 : ms); if (ms > 1000) t.unref(); return t; };
const nap = (ms: number) => new Promise((ok) => later(ok, ms));
const until = async (what: () => unknown, ms = 3000) => { for (const end = Date.now() + ms; Date.now() < end; await nap(10)) if (what()) return; assert.fail(`it did not happen: ${what}`); };
after(() => { for (const x of open) x.close(); });

test('a page opens on what it brought, asks for the long lists, hears what changes, and leaves alone what does not', async (t) => {
  const s = await shop(t), { p } = s;
  ({ base, cookie } = s);
  await nap(150);
  const html = await (await real(base, { headers: { cookie } })).text(), first = new El('script');
  first.id = 'first';
  first.textContent = /id="first">([^<]*)</.exec(html)![1]!;
  body.append(first);
  g.location.hash = '#make';
  // Something happens between making the page and the moment it listens.
  p.settings.set({ ownerName: 'Ada' });
  p.bus.emit('settings');
  const app = await import(pathToFileURL(new URL('../web/app.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href) as any;
  await until(() => app.S.data.bank && app.S.data.settings?.settings.ownerName === 'Ada');
  assert.equal(body.querySelector('#first'), null, 'what it brought is not left lying in the page');
  assert.ok(!asked.some((x) => /^(me|make|share|loop)\b/.test(x)) && !asked.some((x) => x.startsWith('several?') && /make=/.test(x)), `nothing is asked twice: ${asked}`);
  assert.ok(asked[0]!.startsWith('several?github=') && asked[0]!.includes('bank='), asked[0]);
  assert.match(lines[0]!, /since=/);

  // An event about something that is the same as before: it is asked about, and nothing is drawn again.
  const panel = () => body.querySelector('#panel')!.kids[0], was = panel();
  asked.length = 0;
  p.bus.emit('make');
  await until(() => asked.length);
  await nap(80);
  assert.match(asked[0]!, /^several\?.*\bmake=[^&]*was%3D/);
  assert.equal(panel(), was, 'the same element stands there');

  // News about another side draws nothing here, so what somebody marked stays marked. News about this one does.
  const heard = app.S.data.hear.heard.length;
  p.hear.add({ kind: 'reply', platform: 'x', handle: 'ann', text: 'It opens at once now.' }, 'bot');
  p.bus.emit('hear');
  await until(() => app.S.data.hear.heard.length === heard + 1);
  await nap(30);
  assert.equal(panel(), was, 'the panel of another side is left alone');
  app.go('hear');
  const there = panel();
  p.hear.add({ kind: 'reply', platform: 'x', handle: 'bob', text: 'And it stays quick.' }, 'bot');
  p.bus.emit('hear');
  await until(() => app.S.data.hear.heard.length === heard + 2);
  await until(() => panel() !== there);
  assert.match(body.querySelector('#panel')!.textContent, /stays quick/);
  app.go('make');

  // TensorBank's list is read again only when somebody looks at it.
  const had = app.S.data.bank.evidence;
  asked.length = 0;
  p.bank.addEvidence({ project: 'general', source: 'note', author: 'You', role: 'owner', text: 'The ferry leaves at nine.' });
  p.bus.emit('bank');
  await until(() => asked.length);
  await nap(80);
  assert.ok(asked.every((x) => !x.includes('bank=')), String(asked));
  assert.equal(app.S.data.bank.evidence, had);
  app.go('bank');
  await until(() => app.S.data.bank.evidence === had + 1);
  app.go('make');

  // The answer to a press brings what came of it: no second question, and what the server tells everybody a moment later is not asked about again.
  const { api } = await import(pathToFileURL(new URL('../web/ui.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href) as any;
  await nap(150);
  asked.length = 0;
  const said = await api('settings/set', { patch: { ownerName: 'Edsger' } });
  assert.equal(said.ownerName, 'Edsger', 'the answer itself is as it was');
  assert.equal(app.S.data.settings.settings.ownerName, 'Edsger', 'and the page knows already');
  await app.load('settings');
  await nap(150);
  assert.deepEqual(asked, ['settings/set']);
  // Something else that happened meanwhile comes along with it.
  p.settings.set({ ownerName: 'Barbara' });
  p.bus.emit('settings');
  await api('blocks/add', { handle: 'ann', platform: 'x', why: 'Asked for it', consent: 'She said yes' }).catch(() => undefined);
  await until(() => app.S.data.settings.settings.ownerName === 'Barbara');
  p.settings.set({ ownerName: 'Ada' });
  p.bus.emit('settings');
  await until(() => app.S.data.settings.settings.ownerName === 'Ada');

  // Out of sight it hangs up, and the server knows that nobody looks. Back in sight it hears what it missed.
  assert.equal(p.hub.watchers, 1);
  g.document.hidden = true;
  send(body, 'visibilitychange');
  await until(() => p.hub.watchers === 0);
  p.settings.set({ ownerName: 'Grace' });
  p.bus.emit('settings');
  await nap(100);
  assert.equal(app.S.data.settings.settings.ownerName, 'Ada');
  g.document.hidden = false;
  send(body, 'visibilitychange');
  await until(() => app.S.data.settings.settings.ownerName === 'Grace');
  assert.equal(p.hub.watchers, 1);

  // What follows from it is missed too, so it hears of that as well.
  g.document.hidden = true;
  send(body, 'visibilitychange');
  await until(() => p.hub.watchers === 0);
  p.bus.emit('make');
  await nap(100);
  asked.length = 0;
  g.document.hidden = false;
  send(body, 'visibilitychange');
  await until(() => asked.some((x) => /make=/.test(x)));
  assert.match(asked.find((x) => /make=/.test(x))!, /five=[\s\S]*loop=|loop=[\s\S]*five=/);
});

test('who hears of a change hears of what follows from it, unless only something small changed', async () => {
  const { ScreenBus } = await import('../src/app.ts'), bus = new ScreenBus(), told: string[] = [], since = () => bus.changed(at).sort(), res = { write: (s: string) => void told.push(...(/data: (\[.*\])/.exec(s) ? JSON.parse(/data: (\[.*\])/.exec(s)![1]!) : [])), on: () => undefined } as any;
  let at = bus.now();
  bus.emit('make', true);
  assert.deepEqual(since(), ['make'], 'an agent that only wrote something');
  bus.emit('make');
  assert.deepEqual(since(), ['blocks', 'five', 'hear', 'loop', 'make']);
  at = bus.now();
  assert.deepEqual(since(), []);
  bus.emit('bank');
  assert.deepEqual(since(), ['bank', 'loop']);
  bus.add(res, 's', at);
  assert.deepEqual(told.sort(), ['bank', 'loop'], 'and so does a page that comes back');
  assert.ok(bus.changed('another.5').length > 10, 'of another run nobody knows, so it may be everything');
});
