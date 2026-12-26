// Settings: what is said about the address, a copy and the key that count only when the owner says where they are, and the way back that is read once more when it became another list.
// On the small stand-in for a browser; a made-up server answers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { body, El, g, later, tap } from './browser.ts';

type Row = Record<string, any>;
const calls: [string, Row | undefined][] = [], answers: Record<string, (b?: Row) => unknown> = {};
g.fetch = async (url: string, o?: { body?: string }) => {
  const path = String(url).slice(5), b = o?.body ? JSON.parse(o.body) : undefined, a = answers[path.split('?')[0]!];
  calls.push([path, b]);
  const r = a ? a(b) : {}, status = (r as Row)?.status ?? 200;
  return { ok: status === 200, status, json: async () => r };
};
const web = (f: string) => import(`../web/${f}` as string) as Promise<any>, wait = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => later(r, 1)); };
const settings: Row = { settings: {}, machines: [], memory: [], connections: [], sessions: [], doors: {}, door: {}, version: '2', demo: false, address: 'https://box.example.ts.net', addressIs: 'private', backup: Date.now(), copied: null, keyKept: false, updates: { version: '2', how: 'tell', can: true, ready: null, looked: null, trouble: null, doing: null, last: null } };
const loaded: string[] = [], ctx: any = { S: { data: { settings, make: {}, bank: { projects: [] } }, me: { settings: {} }, demo: false }, go() {}, render() {}, load: async (...t: string[]) => void loaded.push(...t) };
const press = async (el: any) => { assert.ok(el, 'the button is there'); tap(el); await wait(); }, dialogs = () => body.querySelectorAll('dialog'), button = (root: any, text: string) => root.querySelectorAll('button').find((b: any) => b.textContent.includes(text));

test('the address says what it is, and nobody calls one private that was not checked', async () => {
  const { addressSays: says } = await web('settings.js'), at = 'https://x.example';
  assert.match(says({ address: at, addressIs: 'private' }), /Only devices in your Tailscale network reach it/);
  assert.match(says({ address: at, addressIs: 'public' }), /Everybody on the internet/);
  for (const is of ['unchecked', 'off', 'taken', null]) assert.ok(!/private|own devices/i.test(says({ address: at, addressIs: is })), String(is));
  assert.equal(says({ address: null }), 'Open on this computer only.');
});

test('a copy and the key count when the owner says that they are there, and not at the press', async () => {
  const { settingsView } = await web('settings.js'), page = settingsView(ctx);
  body.append(page);
  (El.prototype as any).click ??= () => undefined; // a link that is a download
  Object.assign(answers, { 'copy/make': () => ({ at: Date.now(), file: 'square-1.tsbk' }), 'copy/key': (b?: Row) => (b?.file || b?.seen ? { ok: true } : { key: 'k'.repeat(64), seen: 'mark' }) });
  await press(button(page, 'Save a copy'));
  assert.deepEqual(calls.map(([p]) => p).filter((p) => p.startsWith('copy')), ['copy/make'], 'nothing is claimed yet');
  let d = dialogs().at(-1)!;
  assert.match(d.textContent, /Is it there, all of it\?/);
  await press(button(d, 'Yes, it is saved there'));
  assert.deepEqual(calls.at(-1), ['copy/key', { file: 'square-1.tsbk' }]);
  // This browser does not let a page copy: the key is shown, and nothing says that it was copied.
  await press(button(page, 'Copy the key'));
  d = dialogs().at(-1)!;
  assert.ok(d.textContent.includes('k'.repeat(64)) && /did not allow copying/.test(d.textContent));
  await press(button(d, 'Not now'));
  assert.deepEqual(calls.at(-1), ['copy/key', {}]);
  Object.defineProperty(globalThis, 'navigator', { value: { ...g.navigator, platform: 'Linux', userAgent: 'x', clipboard: { writeText: async () => undefined } }, configurable: true });
  await press(button(page, 'Copy the key'));
  d = dialogs().at(-1)!;
  assert.ok(!d.textContent.includes('kkk') && /on your clipboard/.test(d.textContent));
  await press(button(d, 'Yes, it is saved there'));
  assert.deepEqual(calls.at(-1), ['copy/key', { seen: 'mark' }]);
  page.remove();
});

test('the way back: when it is another list by the time of the press, that one is shown, and only a yes to it goes on', async () => {
  settings.updates = { ...settings.updates, last: { ok: true, from: '1', to: '2', at: 1 } }; // so it asks anew which versions are here
  const { updatesCard } = await web('updates.js'), list = (goes: string, seen: string) => ({ from: '2', to: '1', can: true, why: null, stays: 'Everything else stays.', goes: [goes], seen });
  let now = list('One wish', 'a');
  Object.assign(answers, { updates: () => ({ ...settings.updates, versions: [{ version: '2', release: '2-x', now: true, notes: [] }, { version: '1', release: '1-x', now: false, can: true, notes: [], at: 1 }] }), wayback: () => now, 'updates/back': (b?: Row) => (b!.seen === now.seen ? { to: '1' } : { status: 409, error: 'Something changed since you looked.' }) });
  updatesCard(ctx, settings, () => () => undefined);
  await wait();
  const card = updatesCard(ctx, settings, () => () => undefined);
  body.append(card);
  await press(button(card, 'Go back'));
  assert.match(dialogs().at(-1)!.textContent, /One wish/);
  now = list('2 wishes', 'b');
  await press(button(dialogs().at(-1), 'Go back to 1'));
  assert.deepEqual(calls.filter(([p]) => p === 'updates/back').at(-1)![1], { version: '1', seen: 'a' });
  const again = dialogs().at(-1)!;
  assert.match(again.textContent, /Something was written since you read this.*2 wishes/);
  // It changed once more right before the app stopped, so the one that came back says that it was not what was read.
  answers.updates = () => ({ ...settings.updates, last: { ok: false, again: true, back: true, why: 'Read the list once more.', from: '2', to: '1', at: 1 } });
  now = list('3 wishes', 'b');
  await press(button(again, 'Go back to 1'));
  await new Promise((r) => later(r, 1700));
  await wait();
  assert.match(dialogs().at(-1)!.textContent, /Something was written since you read this.*3 wishes/);
});
