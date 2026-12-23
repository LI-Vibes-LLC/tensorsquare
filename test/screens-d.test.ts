// TensorBank's answer card and its Settle window on a small stand-in for the browser, with the real Bank behind it: what an old screen sends is noticed. Made-up data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Bank, bankMigrations } from '../src/bank/bank.ts';
import { Db } from '../src/core/db.ts';

class El {
  tagName: string; kids: (El | string)[] = []; on: Record<string, ((e: unknown) => unknown)[]> = {}; dataset: Record<string, string> = {}; attrs: Record<string, string> = {};
  style = { setProperty() {} }; classList = { add() {}, remove() {} }; value = ''; disabled = false; open = false; type = '';
  constructor(name: string) { this.tagName = name.toUpperCase(); }
  addEventListener(t: string, fn: (e: unknown) => unknown) { (this.on[t] ??= []).push(fn); }
  append(...k: (El | string)[]) { this.kids.push(...k); }
  replaceChildren(...k: (El | string)[]) { this.kids = k; }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5)] = String(v); }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  removeAttribute(k: string) { delete this.attrs[k]; }
  get text(): string { return this.kids.map((k) => (k instanceof El ? k.text : String(k))).join(' '); }
  all(): El[] { return this.kids.flatMap((k) => (k instanceof El ? [k, ...k.all()] : [])); }
  fire(t: string) { for (const fn of this.on[t] ?? []) fn({ preventDefault() {}, currentTarget: this, target: this }); }
  showModal() {} close() { this.fire('close'); } remove() { layer.kids = layer.kids.filter((x) => x !== this); }
  contains() { return false; } focus() {} matches() { return false; } showPopover() {} hidePopover() {}
  querySelector() { return null; } querySelectorAll() { return []; }
}
const layer = new El('div'), toasts = new El('div'), g = globalThis as Record<string, unknown>;
let b: Bank, sent: { path: string; body: any }[] = [];
Object.assign(g, {
  Node: El, window: globalThis, location: { hostname: 'localhost', origin: 'http://localhost' }, addEventListener() {}, dispatchEvent: () => true, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {} },
  document: { createElement: (n: string) => new El(n), createElementNS: (_: string, n: string) => new El(n), activeElement: null, body: {}, hidden: false, querySelector: (q: string) => (q === '#layer' ? layer : q === '#toasts' ? toasts : null), querySelectorAll: () => [] },
  // The same few lines as in app.ts.
  fetch: async (url: string, o?: { body?: string }) => {
    const [path, query] = String(url).slice(5).split('?') as [string, string | undefined], q = new URLSearchParams(query), x = o?.body ? JSON.parse(o.body) : undefined;
    sent.push({ path, body: x });
    try {
      const json = path === 'asks' ? b.asksOf(q.get('fact')!) : path === 'source' ? { standing: b.standing(q.get('project')!, q.get('subject')!) } : path === 'bank/learn' ? b.learn(x.q, x.id, x.head) : path === 'bank/settle' ? b.settle(x) : {};
      return { ok: true, status: 200, json: async () => json };
    } catch (e) {
      return { ok: false, status: (e as { status: number }).status, json: async () => ({ error: (e as Error).message }) };
    }
  },
});
const web = async (f: string): Promise<any> => import(pathToFileURL(new URL(`../web/${f}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href);
const rest = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 1)); };
const fresh = () => {
  let t = Date.UTC(2026, 9, 5);
  b = new Bank(new Db(':memory:', bankMigrations), { emit() {} }, { now: () => (t += 500), zone: () => 'UTC' });
  b.ensureProject({ key: 'acme', name: 'Acme' });
  sent = [];
  layer.kids = [];
};
const ctx = { S: { data: { bank: { projects: [{ key: 'acme', name: 'Acme', links: [] }] } } }, render() {}, load: async () => {} };
const settle = (statement: string, o: object = {}) => b.settle({ project: 'acme', kind: 'decision', subject: 'marketing', statement, ...o });
const suggest = (statement: string, o: object = {}) => b.suggest({ project: 'acme', kind: 'decision', subject: 'marketing', statement, level: 'agent', ...o });
const button = (root: El, says: string) => { const n = root.all().find((x) => x.tagName === 'BUTTON' && x.text.trim() === says); assert.ok(n, `a button that says ${says}`); return n; };
const submit = async () => { layer.all().find((x) => x.tagName === 'FORM')!.fire('submit'); await rest(); };
const line = 'Who signs advertisements?';

test('G15: the card that is pressed says which version it was, and one that changed since is not picked', async () => {
  fresh();
  const bank = await web('bank.js'), q = 'Who handles wages?', f = settle('Mira Walsh', { value: 'Mira Walsh' }), a = b.ask(q, { projects: ['acme'] }), got: any[] = [], card = bank.answerCard(ctx, a, undefined, q, (r: unknown) => got.push(r)) as El;
  const g = settle('Lee handles only sales.', { replaces: f.id, value: 'Lee' });
  button(card, 'I meant this').fire('click');
  await rest();
  assert.deepEqual(sent.at(-1), { path: 'bank/learn', body: { q, id: f.id, head: f.id } });
  assert.deepEqual([got, b.ask(q, { projects: ['acme'] }).state], [[], 'unknown']);
  // Asked again, the card is the one that stands now, and it works.
  button(bank.answerCard(ctx, b.ask(q, { projects: ['acme'] }), undefined, q, (r: unknown) => got.push(r)), 'I meant this').fire('click');
  await rest();
  assert.equal(got[0].fact.id, g.id);
});
test('an answer that is over is not offered to change: there is nothing in force to change', async () => {
  fresh();
  const bank = await web('bank.js'), f = settle('Mira does marketing.');
  b.retire(f.id, 'Closed');
  const a = b.ask('Who does marketing?', { projects: ['acme'] }), card = bank.answerCard(ctx, a, undefined, 'Who does marketing?', () => {}) as El;
  assert.deepEqual([a.state, a.fact!.id], ['unknown', f.id]);
  assert.ok(!/Change it/.test(card.text));
  button(card, 'Settle something about this');
});
test('G17: a window that was open during a Forget keeps what the owner wrote, loses the line that is gone, and settles on the second press', async () => {
  fresh();
  const bank = await web('bank.js'), ui = await web('ui.js'), s = suggest('Marie Klein', { asks: [line, 'Who talks to papers?'] }), f = settle('Marie Klein', { replaces: s.id, asks: [line, 'Who talks to papers?'] }), box = `se:c:${f.id}:a`;
  bank.settle(ctx, { ...f, replacing: true });
  await rest();
  assert.equal(ui.typed(box), `${line}\nWho talks to papers?`);
  ui.setTyped(box, `${line}\nWho talks to papers?\nWho books the stand?`);
  ui.setTyped(`se:c:${f.id}:t`, 'Anne James');
  b.forget({ factId: s.id });
  // Something else was added on another screen.
  const now = settle('Marie Klein', { replaces: f.id, asks: ['Who writes the ads?'] });
  await submit();
  assert.deepEqual([b.fact(now.id)!.status, sent.filter((x) => x.path === 'bank/settle').length], ['current', 1], 'refused');
  // The one that stands now is opened again, and what is typed there is this one's own.
  layer.kids = [];
  bank.settle(ctx, { ...now, replacing: true });
  await rest();
  const mine = `se:c:${now.id}:a`;
  ui.setTyped(mine, 'Who writes the ads?\nWho books the stand?');
  ui.setTyped(`se:c:${now.id}:t`, 'Anne James');
  // The line goes from under the open window, by the clean-up after another Forget.
  (b as unknown as { db: Db }).db.run('UPDATE bank_facts SET asks = NULL WHERE id = ?', now.id);
  await submit();
  assert.match(layer.text, /The other ways to ask changed since you opened this/);
  assert.equal(ui.typed(mine), 'Who books the stand?', 'what the owner wrote stays, and what is gone does not come back');
  await submit();
  const last = b.standing('acme', 'marketing')!;
  assert.deepEqual([last.statement, b.asksOf(last.id).asks], ['Anne James', ['Who books the stand?']]);
});
test('G17: a window that was closed and is opened after a Forget does not hold the old line either', async () => {
  fresh();
  const bank = await web('bank.js'), ui = await web('ui.js'), s = suggest('Marie Klein', { asks: [line, 'Who talks to papers?'] }), f = settle('Marie Klein', { replaces: s.id }), box = `se:c:${f.id}:a`;
  bank.settle(ctx, { ...f, replacing: true });
  await rest();
  // One line is taken out and one is added, and then the window is left.
  ui.setTyped(box, `${line}\nWho books the stand?`);
  layer.kids = [];
  b.forget({ factId: s.id });
  bank.settle(ctx, { ...f, replacing: true });
  await rest();
  assert.equal(ui.typed(box), 'Who books the stand?');
  await submit();
  assert.deepEqual(b.asksOf(b.standing('acme', 'marketing')!.id).asks, ['Who books the stand?']);
});
