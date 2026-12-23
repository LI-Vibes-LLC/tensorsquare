// The page side of the one link: it signs in, and goes on to a T3 Code only when this very browser can open it. On the small stand-in for a browser; a made-up server answers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { body, g, heard, later } from './browser.ts';
import { takesSeveral } from './several.ts';

type Row = Record<string, any>;
const calls: { path: string; body: Row | undefined }[] = [];
let w: Row = {};
const state = { version: '9', address: 'https://box.example.ts.net', next: 'address', left: 3, steps: [
  { step: 'runs', title: 'It runs', done: true, skipped: false, say: 'It answers.', why: 'w' },
  { step: 'address', title: 'Open it on your phone', done: false, skipped: false, say: 'One line.', ask: 'May I?', run: { command: 'sudo tailscale serve x', sudo: true }, why: 'w' },
  { step: 't3', title: 'Connect T3 Code', done: false, skipped: false, say: 'It was found.', why: 'w' },
  { step: 'rules', title: 'Settle a first rule', done: false, skipped: false, say: 'None yet.', why: 'w' }] };
g.fetch = async (url: string, o?: { body?: string }) => {
  const path = String(url).slice(5), b = o?.body ? JSON.parse(o.body) : undefined, me = { paired: true, settings: { more: true }, demo: false, version: '9', machines: 0, at: 'x.1' };
  calls.push({ path, body: b });
  const json: unknown = path === 'me' ? (w.paired ? me : { paired: false }) : path === 'pair' ? ((w.paired = true), { ok: true }) : path === 't3here' ? w.t3 : path === 'setup' ? state : path === 't3/connect' ? { url: `${b.address}/oauth/mcp/authorize?x=1` }
    : path === 'make' ? { machines: [], questions: [], helpers: [], projects: [], tasks: [], trouble: [], memory: [], leftovers: {} } : null;
  // The other parts are not this test's: they do not answer, and the page does without.
  return { ok: json !== null, status: json === null ? 500 : 200, json: async () => json ?? { error: 'not here' } };
};
takesSeveral();
const load = async (o: { t3: Row; host?: string; platform?: string; agent?: string; hash?: string; paired?: boolean }) => {
  w = { t3: o.t3, paired: !!o.paired };
  calls.length = 0;
  Object.assign(g.location, { hostname: o.host ?? 'localhost', hash: o.hash ?? '#pair=ABCDE-FGHJK&t3=1', href: 'here' });
  Object.defineProperty(globalThis, 'navigator', { value: { platform: o.platform ?? 'Linux x86_64', userAgent: o.agent ?? 'X11; Linux', onLine: true }, configurable: true });
  await import(`${pathToFileURL(new URL('../web/app.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href}?${Math.random()}`);
  for (let i = 0; i < 12; i++) await new Promise((r) => later(r, 1));
  return { went: g.location.href === 'here' ? null : (g.location.href as string), asked: calls.map((c) => c.path) };
};
const HERE = 'http://127.0.0.1:3773', OWN = 'https://box.example.ts.net:8443', both = { here: HERE, private: OWN, again: null, linux: true };

// First, because the page asks once where T3 Code is.
test('Through a tunnel the first screen says what the ssh line needs, before anybody presses Connect', async () => {
  await load({ t3: { ...both, private: null }, platform: 'MacIntel', agent: 'Macintosh', hash: '#make', paired: true });
  for (let i = 0; i < 12; i++) await new Promise((r) => later(r, 1));
  assert.match(body.querySelector('.setup')!.textContent, /that line needs -L 3773:127\.0\.0\.1:3773 as well\. Then press Connect/);
});
test('On the machine itself the link goes on to T3 Code there, and once more when it is opened again', async () => {
  const one = await load({ t3: both });
  assert.deepEqual([one.went, one.asked.slice(0, 2)], [`${HERE}/oauth/mcp/authorize?x=1`, ['pair', 'me']]);
  assert.equal((await load({ t3: both, hash: '#t3=1', paired: true })).went, `${HERE}/oauth/mcp/authorize?x=1`);
});
test('From another device only the private address will do', async () => {
  assert.equal((await load({ t3: both, host: 'box.example.ts.net', platform: 'iPhone' })).went, `${OWN}/oauth/mcp/authorize?x=1`);
  assert.equal((await load({ t3: { ...both, private: null }, host: 'box.example.ts.net', platform: 'MacIntel' })).went, null);
});
test('Through a tunnel, 127.0.0.1 is the wrong machine: nobody is sent to a page that may not be there', async () => {
  assert.equal((await load({ t3: { ...both, private: null }, platform: 'Win32', agent: 'Windows' })).went, null);
  assert.equal((await load({ t3: both, platform: 'Win32', agent: 'Windows' })).went, `${OWN}/oauth/mcp/authorize?x=1`);
  assert.equal((await load({ t3: { ...both, private: null }, platform: 'Linux armv8l', agent: 'Linux; Android 16' })).went, null);
  // The Square itself runs on Windows or a Mac: then this is the machine.
  assert.equal((await load({ t3: { ...both, private: null, linux: false }, platform: 'Win32', agent: 'Windows' })).went, `${HERE}/oauth/mcp/authorize?x=1`);
});
test('One that wants a new sign-in is gone to first, a connected one not at all, and a plain link stays here', async () => {
  assert.equal((await load({ t3: { ...both, again: 'https://old.example' }, host: 'box.example.ts.net' })).went, 'https://old.example/oauth/mcp/authorize?x=1');
  assert.equal((await load({ t3: { here: null, private: null, again: null, linux: true } })).went, null);
  const plain = await load({ t3: both, hash: '#pair=ABCDE-FGHJK' });
  assert.equal(plain.went, null);
});
test('The first screen shows the list: the next step and T3 Code open, one line to copy, and no question an agent would ask', async () => {
  await load({ t3: { here: null, private: null, again: null, linux: true }, hash: '#make', paired: true });
  for (let i = 0; i < 12; i++) await new Promise((r) => later(r, 1));
  const list = body.querySelector('.setup')!, li = list.querySelectorAll('li');
  assert.equal(li.length, 4);
  assert.match(body.querySelector('.first h2')!.textContent, /1 of 4/);
  assert.match(li[1]!.textContent, /sudo tailscale serve x.*Copy it.*Not needed/);
  assert.ok(!/May I/.test(list.textContent));
  assert.ok(li[2]!.querySelector('input') && !li[2]!.querySelector('details') && li[3]!.querySelector('details'));
});
test('The link pasted into a tab that shows the Square already is taken as well', async () => {
  heard.length = 0;
  await load({ t3: both, hash: '#make', paired: true });
  let again = 0;
  g.location.reload = () => { again++; };
  const go = (hash: string) => { g.location.hash = hash; for (const x of heard) if (x.type === 'hashchange') x.fn({} as never); };
  go('#pair=ABCDE-FGHJK&t3=1'); go('#t3=1'); go('#pair=ABCDE-FGHJK');
  assert.equal(again, 3);
  go('#share'); go('#pair=<b>&t3=1');
  assert.equal(again, 3);
});
