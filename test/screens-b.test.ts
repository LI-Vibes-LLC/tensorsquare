// Screens of TensorBank, Make, Settings and the frame, run on a small stand-in for the browser. Made-up data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { takesSeveral } from './several.ts';

/* ---- a small stand-in for the browser: enough for h(), btn() and the screens ---- */
class FakeNode {
  tagName: string;
  kids: unknown[] = [];
  on: Record<string, ((e: unknown) => unknown)[]> = {};
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  style = { setProperty() {} };
  className = '';
  value: unknown = '';
  hidden = false;
  disabled = false;
  placeholder = '';
  type = '';
  checked = false;
  readOnly = false;
  required = false;
  rows = 0;
  maxLength = 0;
  title = '';
  open = false;
  tabIndex = 0;
  innerHTML = '';
  constructor(name: string) { this.tagName = name.toUpperCase(); }
  addEventListener(type: string, fn: (e: unknown) => unknown) { (this.on[type] ??= []).push(fn); }
  append(...k: unknown[]) { this.kids.push(...k); }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5)] = String(v); }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  removeAttribute(k: string) { delete this.attrs[k]; }
  get text(): string { return this.kids.map((k) => (k instanceof FakeNode ? k.text : String(k))).join(''); }
  all(): FakeNode[] { return this.kids.flatMap((k) => (k instanceof FakeNode ? [k, ...k.all()] : [])); }
  fire(type: string, e: Record<string, unknown> = {}) { for (const fn of this.on[type] ?? []) fn({ preventDefault() {}, currentTarget: this, target: this, ...e }); }
  // Enough of a dialog and of paint() for the screens' own dialogs.
  showModal() {}
  close() { this.fire('close'); }
  remove() { if (layer.kids.includes(this)) layer.kids.splice(layer.kids.indexOf(this), 1); }
  contains() { return false; }
  focus() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  replaceChildren(...k: unknown[]) { this.kids = [...k]; }
  get classList() { return { add() {}, remove() {} }; }
}
const layer = new FakeNode('div');
const toasts = Object.assign(new FakeNode('div'), { matches: () => false, showPopover() {}, hidePopover() {} });
/** Presses the button with these words in the next dialog that opens, as the owner would. */
let answerNext: RegExp | null = null;
const shown: string[] = [];
layer.append = (...k: unknown[]) => {
  layer.kids.push(...k);
  for (const d of k as FakeNode[]) {
    shown.push(d.text);
    const want = answerNext;
    if (want) setTimeout(() => d.all().find((n) => n.tagName === 'BUTTON' && want.test(n.text))?.fire('click'), 0);
  }
};
const calls: { path: string; body: unknown }[] = [];
const replies: Record<string, unknown> = {};
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const g = globalThis as Record<string, unknown>;
g.Node = FakeNode;
g.document = { createElement: (n: string) => new FakeNode(n), createElementNS: (_: string, n: string) => new FakeNode(n), activeElement: null, body: {}, querySelector: (q: string) => (q === '#layer' ? layer : q === '#toasts' ? toasts : null), querySelectorAll: () => [], hidden: false };
g.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} };
g.addEventListener = () => {};
g.dispatchEvent = () => true;
g.window = globalThis;
g.location = { hostname: 'localhost', origin: 'http://localhost' };
g.fetch = async (url: string, o?: { body?: string }) => {
  if (!String(url).startsWith('/api/')) return new Promise(() => {});
  calls.push({ path: String(url).slice(5), body: o?.body ? JSON.parse(o.body) : undefined });
  // A reply may also be held back, as on a slow phone (round 3).
  const path = String(url).slice(5), r = typeof replies[path] === 'function' ? await (replies[path] as () => { status: number; json: unknown } | Promise<{ status: number; json: unknown }>)() : { status: 200, json: replies[path] ?? (path.startsWith('asks?') ? { asks: [], rev: '' } : {}) };
  return { ok: r.status < 400, status: r.status, json: async () => r.json };
};
takesSeveral();
const web = (f: string) => pathToFileURL(new URL(`../web/${f}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href;
const load = async (f: string): Promise<any> => import(web(f));
const src = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8');
const MINE = ['bank.js', 'make.js', 'settings.js', 'app.js'];

const task = (status: string, o: Record<string, unknown> = {}) => ({ machine: 'm1', thread_id: `t-${status}`, title: `A ${status} task`, status, waiting: 0, agent: 'Agent', updated_at: Date.now() - 60_000, ...o });

/* ---- F42: only finished work counts as finished ---- */
test('F42: failed, cut off and stopped tasks light up as needing you, and the headline says so', async () => {
  const make = await load('make.js');
  for (const s of ['failed', 'interrupted', 'cancelled', 'something-new']) assert.equal(make.light(task(s)), 'need', s);
  for (const s of ['completed', 'idle']) assert.equal(make.light(task(s)), 'done', s);
  assert.equal(make.light(task('running')), 'run');
  const d = { make: { tasks: [task('failed')], questions: [], machines: [{ id: 'm1', status: 'ok' }] } };
  const lights = make.lights(d, { S: { data: d } });
  assert.deepEqual(lights.map((l: { state: string }) => l.state), ['need']);
  const [a, b] = make.headline(d, lights.filter((l: { state: string }) => l.state === 'need').length);
  assert.equal(a, 'One thing did not finish.');
  assert.equal(b, 'One needs you.');
  assert.doesNotMatch(`${a} ${b}`, /finished this week|Nothing needs you/);
});

test('F42 and tasksTotal: the panel lists what did not finish, and says how many tasks are not shown', async () => {
  const make = await load('make.js');
  const tasks = [task('failed'), ...Array.from({ length: 10 }, (_, i) => task('completed', { thread_id: `c${i}` }))];
  const ctx = { S: { data: { make: { tasks, tasksTotal: 30, questions: [], machines: [{ id: 'm1', status: 'ok', label: 'Desk' }], leftovers: { now: [], past: [], wishes: [], next: '' } } }, me: { settings: {} } }, render() {}, load: async () => {} };
  const out = new FakeNode('div');
  out.append(...[make.panel(ctx)].flat(Infinity).filter(Boolean));
  const text = out.text;
  assert.match(text, /Did not finish.*A failed task/);
  // 30 in all; 1 that did not finish and 8 finished are shown.
  assert.match(text, /21 more tasks not shown here\. Search at the top finds any of them\./);
});

/* ---- F41: a typed answer always has Send, and Enter in an input method never sends ---- */
test('F41: Send appears with the first letter, and a composing Enter sends nothing', async () => {
  const make = await load('make.js');
  const q = { id: 'q1', machine: 'm1', thread_id: 't1', title: 'A task', agent: 'Agent', first_at: Date.now(), state: 'open', asked: [{ id: 'a1', question: 'Which name?', options: [], multiSelect: false }] };
  const card: FakeNode = make.question({ S: { data: {} }, render() {} }, q);
  const send = card.all().find((n) => n.tagName === 'BUTTON' && n.text === 'Send');
  const input = card.all().find((n) => n.tagName === 'INPUT');
  assert.ok(send && input, 'a Send button is there from the start, for every width');
  assert.equal(send.hidden, true);
  input.value = 'half';
  input.fire('input');
  assert.equal(send.hidden, false, 'Send shows as soon as there is text, without a redraw');
  calls.length = 0;
  input.fire('keydown', { key: 'Enter', isComposing: true });
  input.fire('keydown', { key: 'Enter', keyCode: 229 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 0, 'Enter that finishes a word does not send');
  input.fire('keydown', { key: 'Enter' });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls.map((c) => c.path), ['question/answer']);
});

test('F41, the class: every Enter handler in these screens ignores an input method, and forms are guarded once for every screen', () => {
  for (const f of MINE) {
    for (const m of src(f).matchAll(/e\.key === 'Enter'[^;{]*/g)) {
      assert.match(m[0], /isComposing/, `${f}: ${m[0]}`);
      assert.match(m[0], /keyCode !== 229/, `${f}: ${m[0]}`);
    }
  }
  assert.match(src('app.js'), /addEventListener\('submit', \(e\) => \{ if \(Date\.now\(\) - composed < 100\)/);
});

/** What Settings gets about new versions when there is none. */
const UPDATES = { version: '1', how: 'tell', can: true, ready: null, looked: null, trouble: null, doing: null, last: null };

/* ---- F40 and F52: Settings shows what the server says, 0 as 0, and the bot's port ---- */
test('F40 and F52: settings shows the server value now, 0 as 0, and where a bot reaches', async () => {
  const { settingsView } = await load('settings.js');
  const server = { nightHour: 0, nightlyCap: 0, leftoverReserve: 10, leftoverHours: 12, timeZone: 'UTC', followerGoal: 0, homeViewGoal: 0, blockSize: 100, helperAgent: '', helperModel: '' };
  const ctx = { S: { data: { settings: { settings: server, machines: [], connections: [{ id: 'c1', name: 'Helper bot', kind: 'bot', projects: [], revoked: false }], sessions: [], version: '0.2', updates: UPDATES, doors: { app: 8787, bot: 8788 } }, bank: { projects: [] } }, me: { settings: { ...server, nightlyCap: 20, nightHour: 3 } } }, render() {}, load: async () => {}, go() {} };
  const page: FakeNode = settingsView(ctx);
  const field = (k: string) => page.all().find((n) => n.dataset.keep === `set:${k}`);
  assert.equal(String(field('nightlyCap')?.value), '0', 'the server says 0, not the 20 this browser had');
  assert.equal(String(field('nightHour')?.value), '0');
  assert.equal(String(field('followerGoal')?.value), '0');
  assert.match(page.text, /Your bot reaches this on port 8788 of this machine\./);
});

test('a version that is ready stands first in Settings, where the dot on the gear leads; one that failed does not push itself', async () => {
  const { settingsView } = await load('settings.js');
  const ready = { version: '0.3.0', at: Date.now(), notes: ['Faster.'], failed: false };
  const heads = (updates: object) => {
    const d = { settings: { timeZone: 'UTC' }, machines: [], connections: [], sessions: [], version: '1', updates: { ...UPDATES, ...updates }, doors: {}, door: {}, backup: null };
    const page: FakeNode = settingsView({ S: { data: { settings: d }, me: { settings: {} } }, render() {}, load: async () => {}, go() {} });
    return page.all().filter((n) => n.tagName === 'H2').map((n) => n.text);
  };
  assert.equal(heads({ ready })[0], 'New versions');
  assert.equal(heads({})[0], 'Your machines');
  assert.equal(heads({ ready: { ...ready, failed: true }, last: { ok: false, from: '1', to: '0.3.0', at: Date.now(), why: 'It did not start.' } })[0], 'Your machines');
  for (const u of [{ ready }, {}]) assert.equal(heads(u).filter((x) => x === 'New versions').length, 1);
});

test('what happens to a new version is said for every step, also one this screen does not know, and never about another version', async () => {
  const { settingsView } = await load('settings.js'), now = Date.now(), ready = { version: '0.3.0', at: now, notes: ['Faster.'], failed: false };
  const card = (updates: object) => {
    const d = { settings: { timeZone: 'UTC' }, machines: [], connections: [], sessions: [], version: '1', updates: { ...UPDATES, ...updates }, doors: {}, door: {}, backup: null };
    const page: FakeNode = settingsView({ S: { data: { settings: d }, me: { settings: {} } }, render() {}, load: async () => {}, go() {} });
    return page.all().find((n) => n.tagName === 'SECTION' && n.all().some((x) => x.tagName === 'H2' && x.text === 'New versions'))!.text;
  };
  layer.kids.length = 0;
  assert.match(card({ ready, doing: { to: '0.3.0', step: 'waiting' } }), /Version 0\.3\.0\. It waits until no agent is at work, and goes on by itself\./);
  assert.doesNotMatch(card({ ready, doing: { to: '0.3.0', step: 'waiting' } }), /Update now/, 'it is under way already');
  assert.equal(layer.all().filter((n) => n.tagName === 'DIALOG').length, 0, 'waiting does not cover the page');
  assert.match(card({ ready: { ...ready, held: 'It was taken back by whoever made it.' } }), /It was taken back by whoever made it\./);
  // Two that did not work: each says its own reason, and the one without a known reason claims none.
  const other = { ok: false, from: '1', to: '0.4.0', at: now, why: 'The disk is full.' };
  assert.match(card({ ready: { ...ready, failed: true, why: 'You went back from it.' }, last: other }), /It is not installed by itself again\. You went back from it\..*Version 0\.4\.0 was not installed.*The disk is full\./);
  assert.match(card({ ready: { ...ready, failed: true }, last: { ...other, to: '0.3.0' } }), /It was tried .* and undone\. The disk is full\./);
  assert.match(card({ ready: { ...ready, failed: true, tried: now, why: 'You went back from it.' }, last: other }), /It was tried .* and undone\. You went back from it\..*The disk is full\./);
  assert.match(card({ last: { ...other, ok: null, why: 'Nobody can say which one runs.' } }), /Version 0\.4\.0, .*: Nobody can say which one runs\./);
  replies.updates = { version: '1', doing: null, last: { why: 'The disk is full.' } };
  assert.match(card({ ready, doing: { to: '0.3.0', step: 'mending' } }), /Version 0\.3\.0\. mending/, 'as it is called, never blank');
  assert.match(layer.text, /Updating to 0\.3\.0/);
  await new Promise((r) => setTimeout(r, 1700));
  delete replies.updates;
});

test('the versions that are kept here: what each brought, and what goes and stays is read before the way back begins', async () => {
  const { settingsView } = await load('settings.js'), now = Date.now();
  const version = (v: string, o: object = {}) => ({ version: v, release: `${v}-0`, at: now - 3 * 86_400_000, now: false, notes: [`New in ${v}.`], can: true, why: null, ...o });
  const page = async (updates: object) => {
    const d = { settings: { timeZone: 'UTC' }, machines: [], connections: [], sessions: [], version: '0.7.0', updates: { ...UPDATES, can: true, version: '0.7.0', ...updates }, doors: {}, door: {}, backup: null };
    let drawn = 0;
    const ctx = { S: { data: { settings: d }, me: { settings: {} } }, render() { drawn++; }, load: async () => {}, go() {} };
    settingsView(ctx);
    await new Promise((r) => setTimeout(r, 30));
    return { drawn, page: settingsView(ctx) as FakeNode };
  };
  replies.updates = { version: '0.7.0', doing: null, last: null, versions: [version('0.7.0', { now: true, can: false }), version('0.6.0'), version('0.3.0', { at: null }), version('0.2.0', { can: false, why: 'Not all of its files are here any more.' })] };
  replies['wayback?to=0.6.0'] = { from: '0.7.0', to: '0.6.0', can: true, why: null, stays: 'Everything else stays as it is now.', goes: ['2 model tests, with their pictures.'], seen: 'abc' };
  const p = await page({ last: { ok: null, back: true, from: '0.7.0', to: '0.8.0', at: now, why: 'You went back from it.' } }), text = p.page.text;
  assert.ok(p.drawn > 0, 'the list comes after the page');
  assert.match(text, /You went back from 0\.8\.0 to 0\.7\.0/);
  for (const x of [/0\.7\.0.*In use since/, /0\.6\.0.*You had it from.*New in 0\.6\.0\./, /0\.3\.0.*You had it before/, /Not all of its files are here any more\./]) assert.match(text, x);
  const press = p.page.all().filter((n) => n.tagName === 'BUTTON' && n.text.trim() === 'Go back');
  assert.equal(press.length, 2, 'only where it can be done');
  layer.kids.length = 0;
  press[0]!.fire('click');
  await new Promise((r) => setTimeout(r, 30));
  assert.match(layer.text, /Go back to 0\.6\.0.*has no place for this:.*2 model tests.*What goes is still in the backup that is made first.*Everything else stays.*Stay on 0\.7\.0/);
  assert.match((await page({ doing: { to: '0.6.0', step: 'waiting', back: true } })).page.text, /Back to version 0\.6\.0\./);
  assert.match((await page({ last: { ok: false, back: true, from: '0.7.0', to: '0.6.0', at: now, why: 'It did not start.' } })).page.text, /Going back to version 0\.6\.0 did not work .*It did not start\./);
  assert.match((await page({ ready: { version: '0.8.0', at: now, notes: [], failed: true, back: true, tried: now, why: 'You went back from it.' } })).page.text, /You went back from it .*It is not installed by itself again\..*Update again/);
  delete replies.updates;
  delete replies['wayback?to=0.6.0'];
});

test('F40, the class: no number in these screens falls back with ||', () => {
  for (const f of MINE) assert.doesNotMatch(src(f), /\|\|\s*0\b|s\[k\]\s*\|\||Number\([^)]*\|\|/, f);
});

/* ---- F43: the TensorBank read asks for one part and says how many there are ---- */
test('F43: the bank read asks for a part, a project and a size, and the screen offers more', async () => {
  const bank = await load('bank.js');
  assert.equal(bank.query(), 'part=facts&limit=30');
  const facts = Array.from({ length: 3 }, (_, i) => ({ id: `fa${i}`, project: 'p', kind: 'decision', level: 'settled', status: 'current', statement: `Fact ${i}`, subject: `s${i}`, from: Date.now(), by: 'owner' }));
  const ctx = { S: { data: { bank: { part: 'facts', project: null, facts, total: 450, totals: { facts: 450, open: 2, old: 7 }, lessons: [], projects: [{ key: 'p', name: 'P', links: [] }], changes: [], evidence: 1, unread: 0 } } }, render() {}, load: async () => {} };
  const page: FakeNode = bank.page(ctx);
  assert.match(page.text, /Settled \(450\)/);
  assert.match(page.text, /Not settled \(2\)/);
  assert.match(page.text, /Replaced \(7\)/);
  assert.match(page.text, /Showing the newest 3 of 450\./);
  assert.ok(page.all().some((n) => n.tagName === 'BUTTON' && /^Show (200 more|the last)/.test(n.text)));
});

test('F43 and F35, the class: search opens one item by id, and settling a suggestion names it', () => {
  assert.match(src('app.js'), /run: \(\) => \{ go\('bank'\); void bank\.openItem\(ctx, x\.id\); \}/);
  assert.match(src('bank.js'), /replaces: f\.replacing \|\| f\.status === 'suggested' \? f\.id : undefined/);
  assert.doesNotMatch(src('bank.js'), /\.slice\(0, 80\)/, 'no silent cut of the list');
});

/* ---- F17: when the session ends, nothing private stays ---- */
test('F17: the end of a session closes, stops, drops and clears everything, then loads again', () => {
  const s = src('app.js'), start = s.indexOf("addEventListener('unpaired'"), body = s.slice(start, s.indexOf('\n});', start));
  for (const part of ['stream?.close()', "querySelectorAll('dialog')", "querySelectorAll('audio, video')", 'S.data = {}', 'forgetAll()', 'sessionStorage.clear()', 'location.reload()']) assert.ok(body.includes(part), part);
  // Sign out of this browser in Settings ends the same way.
  assert.match(src('settings.js'), /if \(!\(await api\('me'\)\)\.paired\) return void window\.dispatchEvent\(new Event\('unpaired'\)\)/);
});

/* ---- F13: Forget says what goes with it ---- */
test('F13 and F7: the Forget question names drafts, recordings, other things and every copy, and says so plainly', async () => {
  const bank = await load('bank.js');
  const say = (r: object) => bank.goesWith(r, 'It goes.', 'This cannot be undone.', '', (k: string) => k.toUpperCase());
  assert.equal(say({ drafts: ['One', 'Two', 'Three', 'Four', 'Five'], posted: 1, recordings: 2 }), 'It goes. These drafts go too: “One”, “Two”, “Three” and 2 more. 2 recordings go too. 1 posted piece stays as posted, without these words as a source. This cannot be undone.');
  assert.equal(say({ drafts: ['Only'] }), 'It goes. This draft goes too: “Only”. This cannot be undone.');
  assert.equal(say({ drafts: ['A', 'B'], recordings: 1 }), 'It goes. These drafts go too: “A” and “B”. 1 recording goes too. This cannot be undone.');
  assert.equal(say({ drafts: [], posted: 0, recordings: 0, copies: 1, projects: ['acme'] }), 'It goes. This cannot be undone.', 'nothing else: the text of today');
  assert.equal(say({ copies: 3, projects: ['acme', 'zen'] }), 'It goes. The same words were kept 3 times, in ACME and ZEN. Every copy goes. This cannot be undone.');
  assert.equal(say({ other: ['a question in Five minutes a day', 'the title of a task'] }), 'It goes. Also gone: a question in Five minutes a day and the title of a task. This cannot be undone.');
});

/* ---- round 2 ---- */
const fact = (o: Record<string, unknown> = {}) => ({ id: 'fa1', project: 'acme', kind: 'promise', level: 'settled', status: 'current', statement: 'Invoices go out by the 10th', subject: 'invoices', value: null, exception: null, from: Date.now(), by: 'owner', ...o });
const bankCtx = () => ({ S: { data: { bank: { projects: [{ key: 'acme', name: 'Acme', links: [] }] } } }, render() {}, load: async () => {} });
async function settleOnce(bank: any, f: object, edit?: (typed: any, set: any) => void) {
  const ui = await load('ui.js');
  layer.kids.length = 0;
  bank.settle(bankCtx(), f);
  await flush();
  edit?.(ui.typed, ui.setTyped);
  const form = layer.all().find((n) => n.tagName === 'FORM')!;
  calls.length = 0;
  form.fire('submit');
  await tick();
  return calls.find((c) => c.path === 'bank/settle')?.body as Record<string, unknown>;
}

test('F29: a due date stays the same calendar day west and east of UTC and across a clock change, and an untouched one is not sent', async () => {
  const bank = await load('bank.js'), ui = await load('ui.js'), was = process.env.TZ;
  try {
    for (const tz of ['America/Los_Angeles', 'Pacific/Honolulu', 'Asia/Tokyo', 'Pacific/Kiritimati', 'Europe/London']) {
      process.env.TZ = tz;
      for (let t = new Date(2027, 0, 1).getTime(); t < new Date(2028, 0, 1).getTime(); t += 86_400_000 / 2) {
        const d = bank.ymd(t);
        assert.equal(bank.ymd(bank.dueAt(d)), d, `${tz} ${d}`);
      }
      const due = new Date(2027, 0, 10, 17).getTime();
      const sent = await settleOnce(bank, fact({ id: `fa-${tz}`, due, replacing: true }), (typed: any, set: any) => {
        assert.equal(typed(`se:c:fa-${tz}:d`), '2027-01-10', `${tz}: the editor shows the day the list shows`);
        set(`se:c:fa-${tz}:t`, 'Invoices go out by the 10th, always');
      });
      assert.ok(sent && !('due' in sent), `${tz}: an untouched date is left out, so it stays`);
      assert.equal(ui.typed(`se:c:fa-${tz}:t`, null), null, 'cleared after it was settled');
      const moved = await settleOnce(bank, fact({ id: `fb-${tz}`, due, replacing: true }), (_t: any, set: any) => set(`se:c:fb-${tz}:d`, '2027-03-14'));
      assert.equal(bank.ymd(moved.due), '2027-03-14', `${tz}: a new date is saved as that same day`);
      const off = await settleOnce(bank, fact({ id: `fc-${tz}`, due, replacing: true }), (_t: any, set: any) => set(`se:c:fc-${tz}:k`, 'decision'));
      assert.equal(off.due, '', 'not a promise any more: the date is cleared');
    }
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
  assert.doesNotMatch(MINE.map(src).join('\n'), /toISOString\(\)\.slice\(0, 10\)/, 'no UTC day in these screens');
});

test('F19: words typed in Settle come back for the same fact, never for another one, and go after Discard or a settle', async () => {
  const bank = await load('bank.js'), ui = await load('ui.js');
  layer.kids.length = 0;
  bank.settle(bankCtx(), fact({ id: 'fx', replacing: true }));
  ui.setTyped('se:c:fx:t', 'Half a new sentence');
  layer.kids[0] && (layer.kids[0] as FakeNode).close();
  bank.settle(bankCtx(), fact({ id: 'fx', replacing: true }));
  assert.equal(ui.typed('se:c:fx:t'), 'Half a new sentence', 'closing keeps what was typed');
  bank.settle(bankCtx(), fact({ id: 'fy', statement: 'Another fact', replacing: true }));
  assert.equal(ui.typed('se:c:fy:t'), 'Another fact', 'another fact starts from its own words');
  bank.settle(bankCtx(), fact({ id: 'fy', statement: 'Another fact', status: 'suggested', level: 'agent' }));
  assert.equal(ui.typed('se:s:fy:t'), 'Another fact', 'settling it is another action, with its own words');
  const discard = layer.all().filter((n) => n.tagName === 'BUTTON' && n.text === 'Discard')[0]!;
  discard.fire('click');
  assert.equal(ui.typed('se:c:fx:t', null), null, 'Discard lets the words go');
});

test('F10: Forget sends what the owner saw, and when it changed meanwhile, shows the new list and asks again', async () => {
  const bank = await load('bank.js');
  let round = 0;
  replies['forgets?fact=fz'] = () => ({ status: 200, json: round === 0 ? { drafts: [], posted: 0, recordings: 0, seen: 'v1' } : { drafts: ['A new draft'], posted: 0, recordings: 0, seen: 'v2' } });
  replies['bank/forget'] = () => (round++ === 0 ? { status: 409, json: { error: 'Something changed since you looked.' } } : { status: 200, json: { removed: 1 } });
  layer.kids.length = 0;
  shown.length = 0;
  calls.length = 0;
  answerNext = /^Forget it$/;
  const ctx = { ...bankCtx(), S: { data: { bank: { projects: [], part: 'facts', project: null, facts: [fact({ id: 'fz', status: 'replaced' })], total: 1, totals: { facts: 0, open: 0, old: 1 }, changes: [], evidence: 0, unread: 0 } } } };
  const pageEl: FakeNode = bank.page(ctx);
  pageEl.all().find((n) => n.tagName === 'BUTTON' && n.text === 'Forget')!.fire('click');
  await tick(80);
  answerNext = null;
  const forgets = calls.filter((c) => c.path === 'bank/forget').map((c) => c.body);
  assert.deepEqual(forgets, [{ fact: 'fz', seen: 'v1' }, { fact: 'fz', seen: 'v2' }], 'each try sends what that question showed');
  assert.equal(shown.length, 2, 'asked twice: never retried alone');
  assert.match(shown[1]!, /Something changed since you looked\. This is what goes now\..*“A new draft”/);
  delete replies['bank/forget'];
});

test('F31: every waiting wish shows with a count and a way to remove it; finished ones wait behind Show more', async () => {
  const make = await load('make.js');
  const wishes = [...Array.from({ length: 11 }, (_, i) => ({ id: `w${i}`, text: `Wish ${i}`, status: 'waiting' })), { id: 'r1', text: 'Running one', status: 'running' }, ...Array.from({ length: 6 }, (_, i) => ({ id: `d${i}`, text: `Done ${i}`, status: 'done' }))];
  const ctx = { S: { data: { make: { tasks: [], questions: [], machines: [{ id: 'm1', status: 'ok', label: 'Desk' }], leftovers: { now: [], past: [], wishes, wishesTotal: 30, next: '' } } }, me: { settings: {} } }, render() {}, load: async () => {} };
  const out = new FakeNode('div');
  out.append(...[make.panel(ctx)].flat(Infinity).filter(Boolean));
  const text = out.text;
  for (let i = 0; i < 11; i++) assert.ok(out.all().some((n) => n.tagName === 'SPAN' && n.text === `Wish ${i}`), `Wish ${i}`);
  assert.match(text, /11 wishes waiting, One running/);
  assert.equal(out.all().filter((n) => n.tagName === 'BUTTON' && /^Remove: Wish/.test(n.attrs['aria-label'] ?? '')).length, 11, 'each waiting wish can be removed');
  assert.match(text, /Show 3 more wishes/);
  assert.match(text, /12 older finished wishes not shown\./);
});

test('F25, F36 and F35: whole numbers only, the door as it really is, and what a bot can do', async () => {
  const st = await load('settings.js');
  assert.deepEqual(st.wholeNumber('3', 0, 23), { ok: true, v: 3 });
  assert.deepEqual(st.wholeNumber('0', 0, 20), { ok: true, v: 0 });
  for (const bad of ['1.5', '24', '-1', '', 'x', '1e1x']) assert.equal(st.wholeNumber(bad, 0, 23).ok, false, bad);
  assert.equal(st.wholeNumber('1.5', 0, 20).why, 'Not saved. Use a whole number from 0 to 20.');
  assert.equal(st.wholeNumber('-2', 0).why, 'Not saved. Use a whole number, 0 or more.');
  assert.equal(st.doorSays(true, { on: false, error: 'the port is taken' }, 8788), 'It could not open: the port is taken');
  assert.match(st.doorSays(true, { on: true, error: null }, 8788), /^It is open on port 8788 of this machine\./);
  assert.equal(st.doorSays(true, undefined, 8788), 'Opening it', 'never says open before it is');
  assert.equal(st.doorSays(false, { on: false, error: null }), 'It is closed, and nothing listens there');
  assert.match(src('settings.js'), /It can read the projects you tick and save notes there\. It cannot settle or forget anything\./);
  assert.doesNotMatch(src('settings.js'), /Grok|Claude desktop'/, 'no product names as a default');
});

/* ---- round 3 ---- */
const flush = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
/** A reply held back until let go, as from a slow phone or server. */
function hold(path: string, json: unknown = {}, status = 200) {
  let go!: () => void;
  const p = new Promise<void>((r) => (go = r));
  replies[path] = () => p.then(() => ({ status, json }));
  return () => { go(); };
}
const btnIn = (root: FakeNode, words: RegExp) => root.all().find((n) => n.tagName === 'BUTTON' && words.test(n.text))!;
const makeCtx = (o: Record<string, unknown> = {}) => ({ S: { data: { make: { tasks: [task('running', { thread_id: 't1' })], questions: [], machines: [{ id: 'm1', status: 'ok', label: 'Desk', signedIn: true }], projects: [], leftovers: { now: [], past: [], wishes: [], next: '' }, ...o } }, me: { settings: {} } }, render() {}, load: async () => {} });
const talkPath = 'talk?machine=m1&thread=t1';
/** Opens a task under fake timers; gives the dialog and a way to move the clock. */
async function openTaskWith(make: any, ctx: any) {
  const { mock } = await import('node:test');
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout'] });
  layer.kids.length = 0;
  void make.openTask(ctx, 'm1', 't1');
  await flush();
  const d = layer.kids[layer.kids.length - 1] as FakeNode;
  return { d, later: async (ms = 4000) => { mock.timers.tick(ms); await flush(); }, done: () => { d.close(); mock.timers.tick(5000); mock.timers.reset(); } };
}

test('F1: a slow send never empties what was typed after it, in every Make form', async () => {
  const make = await load('make.js'), ui = await load('ui.js');
  // Saying something in a task.
  replies[talkPath] = { lines: [] };
  const ctx = makeCtx({ tasks: [task('completed', { thread_id: 't1' })] });
  const t = await openTaskWith(make, ctx);
  ui.setTyped('say:t1', 'Please check the total.');
  let go = hold('task/say');
  t.d.all().find((n) => n.tagName === 'FORM')!.fire('submit');
  await flush();
  ui.setTyped('say:t1', 'I also need the invoice number.');
  go();
  await flush();
  assert.equal(ui.typed('say:t1', null), 'I also need the invoice number.', 'words typed while it was sending stay');
  ui.setTyped('say:t1', 'Thanks.');
  replies['task/say'] = {};
  t.d.all().find((n) => n.tagName === 'FORM')!.fire('submit');
  await flush();
  assert.equal(ui.typed('say:t1', null), null, 'untouched since: it goes');
  t.done();
  // Starting a task.
  replies['agents?machine=m1'] = [];
  layer.kids.length = 0;
  make.startDialog(ctx, 'Fix the header');
  go = hold('task/start', { machine: 'm1', thread_id: 't1' });
  btnIn(layer, /^Start$/).fire('click');
  await flush();
  ui.setTyped('st:text', 'Fix the header and the footer');
  const { mock } = await import('node:test');
  mock.timers.enable({ apis: ['setTimeout'] });
  go();
  await flush();
  for (const d of [...layer.kids] as FakeNode[]) d.close();
  mock.timers.tick(5000);
  mock.timers.reset();
  assert.equal(ui.typed('st:text', null), 'Fix the header and the footer');
  // A wish.
  const out = new FakeNode('div');
  out.append(...[make.panel(ctx)].flat(Infinity).filter(Boolean));
  ui.setTyped('wish', 'Tidy the readme');
  go = hold('wish/add');
  out.all().filter((n) => n.tagName === 'FORM').find((n) => n.all().some((x) => x.dataset.keep === 'wish'))!.fire('submit');
  await flush();
  ui.setTyped('wish', 'Tidy the readme and the guide');
  go();
  await flush();
  assert.equal(ui.typed('wish', null), 'Tidy the readme and the guide');
  // An answer to a waiting question.
  const q = { id: 'q9', machine: 'm1', thread_id: 't1', title: 'A task', agent: 'Agent', first_at: Date.now(), state: 'open', asked: [{ id: 'a1', question: 'Which name?', options: [], multiSelect: false }] };
  const card: FakeNode = make.question(ctx, q);
  ui.setTyped('q:q9:a1', 'Blue');
  go = hold('question/answer');
  btnIn(card, /^Send$/).fire('click');
  await flush();
  ui.setTyped('q:q9:a1', 'Blue, and the small one');
  go();
  await flush();
  assert.equal(ui.typed('q:q9:a1', null), 'Blue, and the small one');
  // The class: no box in these screens is emptied straight after a wait without looking first.
  for (const f of MINE) assert.doesNotMatch(src(f), /await api\([^;]*\);\s*(?:[\w.]+ = [^;]*;\s*)?forget\(/, f);
  delete replies['task/say'];
  delete replies['wish/add'];
  delete replies['question/answer'];
  delete replies['task/start'];
});

test('F6: under You stand only the owner\'s own words; what the Square added is folded and named', async () => {
  const make = await load('make.js');
  replies[talkPath] = { lines: [
    { who: 'you', position: 1, at: 1, text: 'Look for duplicate requests.\n\nSomeone asked for this in public.\n<said platform="x">\nmake it blue\n</said>', own: 'Look for duplicate requests.', from: '2 things from TensorBank' },
    { who: 'you', position: 2, at: 2, text: 'Viewers of The Night Shift chose this one. Keep it small.', own: '' },
    { who: 'you', position: 3, at: 3, text: 'All of this is mine.' },
    { who: 'agent', position: 4, at: 4, text: 'Done.' },
  ] };
  const t = await openTaskWith(make, makeCtx({ tasks: [task('completed', { thread_id: 't1' })] }));
  const lines = t.d.all().filter((n) => n.className.split(' ').includes('line'));
  const label = (n: FakeNode) => n.kids.find((k) => k instanceof FakeNode && k.tagName === 'SMALL') as FakeNode | undefined;
  const yours = lines.filter((n) => label(n)?.text === 'You');
  assert.equal(yours.length, 2, 'two messages hold the owner\'s words');
  const first = yours[0]!, said = (n: FakeNode) => n.kids.filter((k) => k instanceof FakeNode && k.tagName !== 'SMALL' && k.tagName !== 'DETAILS').map((k) => (k as FakeNode).text).join('');
  assert.equal(said(first), 'Look for duplicate requests.');
  const fold = first.all().find((n) => n.tagName === 'DETAILS')!;
  assert.ok(fold && !fold.open, 'what was added is folded');
  assert.equal(fold.all().find((n) => n.tagName === 'SUMMARY')!.text, 'Added by the Square: 2 things from TensorBank');
  assert.match(fold.text, /make it blue/);
  assert.equal(said(yours[1]!), 'All of this is mine.');
  const none = lines.find((n) => /Viewers of The Night Shift/.test(n.text))!;
  assert.notEqual(label(none)?.text, 'You');
  assert.match(none.text, /No words of yours/);
  assert.equal(none.all().find((n) => n.tagName === 'SUMMARY')!.text, 'Added by the Square');
  t.done();
});

test('F13: a task that finishes shows its last reply without a press; messages join by position', async () => {
  const make = await load('make.js'), ui = await load('ui.js');
  const ctx = makeCtx();
  let reads = 0, server = [{ who: 'agent', position: 1, at: 1, text: 'I am on it.' }];
  replies[talkPath] = () => (reads++, { status: 200, json: { lines: server } });
  const t = await openTaskWith(make, ctx);
  assert.equal(reads, 1);
  // The owner says something; it shows at once, and the task is read again.
  ui.setTyped('say:t1', 'Please check the total.');
  replies['task/say'] = {};
  t.d.all().find((n) => n.tagName === 'FORM')!.fire('submit');
  await flush();
  assert.equal(reads, 2, 'read again after sending');
  const count = (words: string) => t.d.all().filter((n) => n.className.split(' ').includes('line') && n.text.includes(words)).length;
  assert.equal(count('Please check the total.'), 1, 'shown once while T3 Code has not got it yet');
  // T3 Code finishes the task straight away: the state and time change, and the screen reads once more.
  server = [...server, { who: 'you', position: 2, at: 2, text: 'Please check the total.' }, { who: 'agent', position: 3, at: 3, text: 'The total is 42.' }];
  (ctx.S.data.make.tasks[0] as any).status = 'completed';
  (ctx.S.data.make.tasks[0] as any).updated_at = Date.now();
  await t.later();
  assert.equal(count('The total is 42.'), 1, 'the last reply is there without a press');
  assert.equal(count('Please check the total.'), 1, 'the owner\'s line is not shown twice');
  const n = reads;
  await t.later();
  await t.later();
  assert.equal(reads, n, 'nothing changed: no more reads');
  t.done();
  delete replies['task/say'];
});

test('a task that says the same is not drawn again, so what is marked stays marked; opened again, it stands there at once', async () => {
  const make = await load('make.js'), path = 'talk?machine=m1&thread=t1', asked: string[] = [];
  let mark = 'm-1', server = [{ who: 'agent', position: 1, at: 1, text: 'Reading the import.' }], hang = false;
  const answer = (was: string) => () => { asked.push(was); return hang ? new Promise(() => undefined) : { status: 200, json: was === mark ? { same: true } : { mark, lines: server } }; };
  replies[path] = answer('');
  for (const was of ['m-1', 'm-2']) replies[`${path}&was=${was}`] = answer(was);
  const ctx = makeCtx(), line = (d: FakeNode) => d.all().find((n) => n.className.split(' ').includes('line'));
  let t = await openTaskWith(make, ctx);
  const first = line(t.d)!;
  await t.later();
  await t.later();
  assert.equal(line(t.d), first, 'it was read twice more, and the same element stands there');
  assert.ok(asked.length >= 3 && asked.at(-1) === 'm-1');
  (ctx.S.data.make.tasks[0] as any).title = 'Another name';
  await t.later();
  assert.match(t.d.text, /Another name/);
  server = [...server, { who: 'agent', position: 2, at: 2, text: 'Found it.' }];
  mark = 'm-2';
  await t.later();
  assert.match(t.d.text, /Found it/);
  t.done();
  // Opened again while T3 Code is slow: what was read last is there already.
  hang = true;
  t = await openTaskWith(make, ctx);
  assert.match(t.d.text, /Found it/);
  assert.doesNotMatch(t.d.text, /Loading/);
  t.done();
  delete replies[path];
});

test('F26 and F10: without a sign-in a machine is never Working; the demo offers no connection', async () => {
  const make = await load('make.js'), st = await load('settings.js');
  const out = new FakeNode('div');
  out.append(...[make.panel(makeCtx({ tasks: [], machines: [{ id: 'm1', status: 'ok', label: 'Desk', base: 'http://desk.example' }] }))].flat(Infinity).filter(Boolean));
  assert.match(out.text, /Sign in again/);
  assert.ok(btnIn(out, /Connect/), 'with the button');
  assert.equal(make.trouble({ status: 'ok', signedIn: true }), false);
  for (const m of [{ status: 'ok' }, { status: 'ok', signedIn: false }, { status: 'signin', signedIn: true }, { status: 'offline', signedIn: true }]) assert.equal(make.trouble(m), true, JSON.stringify(m));
  assert.match(src('app.js'), /machines\.find\(trouble\)/, 'the top bar uses the same rule');
  const base = { settings: { voice: '', timeZone: 'UTC' }, doors: {}, door: {}, connections: [], sessions: [], version: '1', updates: UPDATES, backup: null };
  const view = (d: object) => { const v: FakeNode = st.settingsView({ S: { data: { settings: { ...base, ...d } }, me: { settings: {} } }, render() {}, load: async () => {}, go() {} }); return v; };
  let v = view({ machines: [{ id: 'm1', label: 'Desk', status: 'ok', base: 'http://desk.example' }] });
  assert.doesNotMatch(v.text, /Working/);
  assert.match(v.text, /Sign in again/);
  assert.ok(btnIn(v, /^Connect again$/));
  v = view({ machines: [{ id: 'm1', label: 'Desk', status: 'ok', base: 'http://desk.example', signedIn: true }] });
  assert.match(v.text, /Working/);
  v = view({ demo: true, machines: [{ id: 'm1', label: 'Example machine', status: 'ok', signedIn: true }] });
  assert.match(v.text, /This is the demo\. Install the Square to connect T3 Code\./);
  assert.equal(v.all().some((n) => n.tagName === 'BUTTON' && /Connect/.test(n.text)), false, 'no button to connect in the demo');
  v = view({ demo: true, machines: [{ id: 'm1', label: 'Example machine', status: 'ok' }] });
  assert.equal(v.all().some((n) => n.tagName === 'BUTTON' && /Connect/.test(n.text)), false);
  const first = new FakeNode('div');
  first.append(...[make.panel({ ...makeCtx({ tasks: [], machines: [] }), S: { ...makeCtx({ tasks: [], machines: [] }).S, demo: true } })].flat(Infinity).filter(Boolean));
  assert.match(first.text, /This is the demo\. Install the Square to connect T3 Code\./);
  assert.equal(first.all().some((n) => n.tagName === 'BUTTON' && /^Connect$/.test(n.text)), false);
});

test('F1: a setting shows what the owner typed until the server took it; a refused one stays, with the reason', async () => {
  const st = await load('settings.js'), ui = await load('ui.js');
  const s = { voice: 'Plain. Short. A bit dry.', timeZone: 'UTC', nightHour: 3 };
  const ctx = { S: { data: { settings: { settings: s, doors: {}, door: {}, connections: [], sessions: [], version: '1', updates: UPDATES, backup: null, machines: [] } }, me: { settings: s } }, render() {}, load: async () => {}, go() {} };
  const box = (v: FakeNode, k: string) => v.all().find((n) => n.dataset.keep === `set:${k}`)!;
  // A draft typed before a reload comes back, and says it is not saved yet.
  ui.setTyped('set:voice', 'Plain. Short. A bit dry. Never shouts.');
  let v: FakeNode = st.settingsView(ctx);
  assert.equal(box(v, 'voice').value, 'Plain. Short. A bit dry. Never shouts.');
  assert.match(v.text, /Not saved yet/);
  // Saving it slowly while the owner keeps typing: the newer words stay.
  const go = hold('settings/set', { ...s, voice: 'Plain. Short. A bit dry. Never shouts.' });
  box(v, 'voice').value = 'Plain. Short. A bit dry. Never shouts.';
  box(v, 'voice').fire('change');
  await flush();
  ui.setTyped('set:voice', 'Plain. Short. A bit dry. Never shouts. Ever.');
  go();
  await flush();
  assert.equal(ui.typed('set:voice', null), 'Plain. Short. A bit dry. Never shouts. Ever.');
  // Accepted and untouched since: the saved value shows.
  replies['settings/set'] = { ...s, voice: 'Plain.' };
  ui.setTyped('set:voice', 'Plain.');
  box(v, 'voice').value = 'Plain.';
  box(v, 'voice').fire('change');
  await flush();
  assert.equal(ui.typed('set:voice', null), null);
  // Refused by the server: the words stay, with the reason.
  replies['settings/set'] = () => ({ status: 400, json: { error: 'That time zone is not known.' } });
  ui.setTyped('set:timeZone', 'Mars/Base');
  v = st.settingsView(ctx);
  box(v, 'timeZone').value = 'Mars/Base';
  box(v, 'timeZone').fire('change');
  await flush();
  assert.equal(ui.typed('set:timeZone', null), 'Mars/Base');
  v = st.settingsView(ctx);
  assert.equal(box(v, 'timeZone').value, 'Mars/Base');
  assert.match(v.text, /That time zone is not known\./);
  // Not a whole number: also kept, with the reason.
  ui.setTyped('set:nightHour', '25');
  v = st.settingsView(ctx);
  box(v, 'nightHour').value = '25';
  box(v, 'nightHour').fire('change');
  v = st.settingsView(ctx);
  assert.equal(box(v, 'nightHour').value, '25');
  assert.match(v.text, /Not saved\. Use a whole number from 0 to 23\./);
  delete replies['settings/set'];
  ui.forget('set:timeZone', 'set:nightHour');
});

test('F7, F8 and F1: settling shows what it replaces, keeps the standing exception, asks before replacing, and survives a slow save', async () => {
  const bank = await load('bank.js'), ui = await load('ui.js');
  const sug = fact({ id: 's1', status: 'suggested', level: 'agent', kind: 'decision', subject: 'Launch price', statement: 'The launch price is $39', value: '$39', exception: null, due: null,
    standing: { id: 'c1', statement: 'The launch price is $29', value: '$29', exception: 'Founders keep the old rate.', due: null } });
  layer.kids.length = 0;
  bank.settle(bankCtx(), sug);
  await flush();
  assert.match(layer.text, /The launch price is \$29/, 'it shows what it would replace');
  assert.equal(ui.typed('se:s:s1:e'), 'Founders keep the old rate.', 'the exception that stands is filled in');
  // Changed elsewhere meanwhile: refused, the dialog stays with what stands now, and the words stay.
  replies['bank/settle'] = () => ({ status: 409, json: { error: 'Something changed since you looked. In force now: "The launch price is $35". Look at it, then settle again.' } });
  replies['source?project=acme&subject=Launch%20price'] = { standing: { id: 'c2', statement: 'The launch price is $35', value: '$35', exception: 'Founders keep the old rate.', due: null } };
  calls.length = 0;
  const form = () => layer.all().find((n) => n.tagName === 'FORM')!;
  form().fire('submit');
  await flush();
  let sent = calls.find((c) => c.path === 'bank/settle')!.body as Record<string, unknown>;
  assert.equal(sent.standing, 'c1');
  assert.equal(sent.replaces, 's1');
  assert.equal(sent.value, '$39');
  assert.ok(!('exception' in sent), 'an untouched exception is left out, so it stays');
  assert.match(layer.text, /The launch price is \$35/, 'it now shows what stands');
  assert.equal(ui.typed('se:s:s1:t'), 'The launch price is $39', 'nothing typed is lost');
  // Looked at, settled: slowly, while the owner edits another fact's words.
  const go = hold('bank/settle', fact({ id: 'n1' }));
  calls.length = 0;
  form().fire('submit');
  await flush();
  sent = calls.find((c) => c.path === 'bank/settle')!.body as Record<string, unknown>;
  assert.equal(sent.standing, 'c2');
  ui.setTyped('se:s:s1:v', '$41');
  go();
  await flush();
  // Typed while it was saving: the whole form goes on, as a change of what was just settled.
  assert.deepEqual(['p', 'k', 's', 't', 'v'].map((k) => ui.typed(`se:c:n1:${k}`, null)), ['acme', 'decision', 'Launch price', 'The launch price is $39', '$41']);
  assert.equal(ui.typed('se:s:s1:t', null), null, 'and the suggestion is closed');
  assert.match(layer.text, /Settled as it was when you pressed/);
  for (const k of ['p', 'k', 's', 't', 'v', 'e', 'd', 'a', 'b', 'w']) ui.forget(`se:c:n1:${k}`);
  // Something new on a subject that has one in force with other words: the owner is asked first.
  replies['bank/settle'] = fact({ id: 'n2' });
  replies['source?project=acme&subject=Opening%20hours'] = { standing: { id: 'c9', statement: 'We open at nine', value: null, exception: null, due: null } };
  layer.kids.length = 0;
  shown.length = 0;
  bank.settle(bankCtx(), { project: 'acme' });
  ui.setTyped('se:new:s', 'Opening hours');
  ui.setTyped('se:new:t', 'We open at ten');
  answerNext = /^Replace it$/;
  calls.length = 0;
  form().fire('submit');
  await tick(60);
  await flush();
  answerNext = null;
  assert.ok(shown.some((t) => /We open at nine/.test(t) && /We open at ten/.test(t)), 'asked, naming both');
  assert.equal((calls.find((c) => c.path === 'bank/settle')!.body as Record<string, unknown>).standing, 'c9');
  // Nothing in force on it: no question, and the server is told so.
  replies['source?project=acme&subject=Closing%20hours'] = { standing: null };
  layer.kids.length = 0;
  shown.length = 0;
  bank.settle(bankCtx(), { project: 'acme' });
  ui.setTyped('se:new:s', 'Closing hours');
  ui.setTyped('se:new:t', 'We close at six');
  calls.length = 0;
  form().fire('submit');
  await flush();
  assert.equal(shown.length, 1, 'no question asked');
  assert.equal((calls.find((c) => c.path === 'bank/settle')!.body as Record<string, unknown>).standing, null);
  delete replies['bank/settle'];
});

/* ---- the Loop: what it opens on, what it says, and what it never swaps ---- */
/** Ideas of one test came in at the same moment, so their order does not hang on a millisecond. */
const SAME = Date.now();
const idea = (o: Record<string, unknown>) => ({ id: 'i1', seen: 'v1', tries: [], stuck: null, holds: null, kind: 'build', format: null, title: 'An idea', what: 'What it is', why: 'Why', hopes: 'More', state: 'ready', said: null, worth: null, public: false, mark: '0a0a0a0a', aim: 'a1', goal: 'A goal', repo: null, evidence: [], shown: true, trial: null, again: null, work: null, place: null, task: null, pr: null, piece: null, untold: null, stars: null, before: null, rec: false, look: null, ord: null, by: null, fact: null, since: Date.now(), queued_at: null, created_at: SAME, tried_at: null, decided_at: null, shipped_at: null, told_at: null, done_at: null, ...o });
const loopCtx = (o: Record<string, unknown> = {}) => {
  const data = { loop: { on: false, hour: 2, cap: 6, left: 6, tonight: null, looks: [], aims: [{ id: 'a1', rev: 1, kind: 'build', title: 'A goal', look: '', proof: '', machine: 'm1', t3_project: 'p1', repo: null, active: true, open: false, auto: false, looking: null, looked_at: null, helper: null, sources: [] }], ideas: [], ended: [], endedTotal: 0, finds: [], none: [], days: 14, sorting: null, fresh: 0, bot: null, laps: { n: 0, days: null, worth: 0 }, projects: [], repos: [], forgets: 0, old: [], moves: [], next: [], blocked: null, queueSeen: 'q1', waits: [],
    // As the server says it: what nobody answered yet, from one list.
    news: ((o.looks ?? []) as any[]).flatMap((l) => l.findings.map((x: any, n: number) => ({ ...x, lid: l.id, n, at: l.at, shelf: { name: 'Acme', paused: false } }))).filter((x) => !x.fact && !x.idea && !x.said), ...o }, github: { repos: [], roads: [], key: false, projects: [] } };
  const c: any = { S: { view: 'loop', data, me: { settings: {} } }, renders: 0, render() { c.renders++; }, go() {}, load: async () => {}, openTask() {}, openPiece() {} };
  return c;
};
const words = (n: FakeNode) => n.all().filter((x) => ['H1', 'H2', 'B', 'BUTTON', 'P', 'SMALL', 'SPAN'].includes(x.tagName)).map((x) => x.text).join('\n');

test('the Loop: two numbers side by side never look the same when they are not, on the page and on the picture', async () => {
  const ui = await load('ui.js'), pic = await import('../src/square/picture.ts');
  for (const [a, b] of [[0.041, 0.044], [2.4, 0.1], [74, 31], [1000.2, 1000.9], [5, 5], [0, 31], [12_345, 12_399], [-1.5, 2]] as const) {
    assert.deepEqual(ui.pair(a, b), pic.pair(a, b), `${a} and ${b}`);
    if (a !== b) assert.notEqual(ui.pair(a, b)[0], ui.pair(a, b)[1]);
  }
});
test('a chosen project that is gone is never swapped for another without a word', async () => {
  const ui = await load('ui.js'), ps = [{ machine: 'm1', id: 'p1', title: 'One' }, { machine: 'm1', id: 'p2', title: 'Two' }];
  assert.equal(ui.chosen('zz:w', ps).id, 'p1', 'nothing chosen yet: the first');
  ui.setTyped('zz:w', 'm1/p9');
  assert.throws(() => ui.chosen('zz:w', ps), /Choose a project/);
  assert.match((ui.places('zz:w', ps) as FakeNode).text, /That project is gone/);
  ui.setTyped('zz:w', 'none');
  assert.equal(ui.chosen('zz:w', ps), null, 'none stays none');
  assert.throws(() => ui.chosen('zz:w', ps, true), /Choose a project/);
  ui.forget('zz:w');
});
test('the Loop opens on what needs the owner, and says so', async () => {
  const loop = await load('loop.js');
  const asks = idea({ state: 'building', title: 'Built, and it asks', task: { waiting: true, status: 'waiting', title: 'T', machine: 'm1', thread_id: 't1' } });
  const page = loop.page(loopCtx({ ideas: [idea({ id: 'i2', state: 'building', title: 'Still going' }), asks] })) as FakeNode;
  assert.match(words(page), /One thing needs you/);
  assert.match(words(page), /The agent asks you something/);
  assert.ok(page.all().some((n) => n.tagName === 'H2' && n.text === 'Built, and it asks'));
  // It is a count only if there are numbers. A verdict without any is what an agent says.
  for (const again of [{ said: 'not' }, { said: 'not', before: null, after: null }, { said: 'held', counted: true, before: 0.041, after: 0.044 }]) assert.match(words(loop.page(loopCtx({ ideas: [idea({ state: 'building', again, task: { waiting: true, status: 'waiting', title: 'T', machine: 'm1', thread_id: 't1' } })] })) as FakeNode), again.said === 'not' ? /A second agent says it does not hold up, without a number/ : /A second agent counted too: it holds up[\s\S]*From 0\.041 to 0\.044/);
  // Nothing at all: no claim that something waits.
  assert.match(words(loop.page(loopCtx()) as FakeNode), /Nothing to decide/);
});
test('the Loop: an idea a search leads to is fetched, and none is shown in its place', async () => {
  const loop = await load('loop.js'), c = loopCtx({ ideas: [idea({})] });
  replies['idea?id=old'] = idea({ id: 'old', title: 'From last spring', state: 'no' });
  loop.show(c, 'old');
  assert.ok(!(loop.page(c) as FakeNode).all().some((n) => n.tagName === 'H2' && n.text === 'An idea'), 'not another one meanwhile');
  await tick();
  assert.ok(c.renders > 0);
  assert.ok((loop.page(c) as FakeNode).all().some((n) => n.tagName === 'H2' && n.text === 'From last spring'));
  loop.show(c, null);
});
const finding = (o: Record<string, unknown> = {}) => ({ seen: 'f1', says: 'Somebody measured this.', means: 'Yours could too.', rec: true, goal: 'a1', ref: '', url: 'https://a.example/', source: 'a.example', quote: 'measured', checked: 'found on the page', ...o });
const lookOf = (o: Record<string, unknown> = {}) => ({ id: 'l1', aim: null, goal: 'What you brought in', at: Date.now(), night: true, read: 4, findings: [], made: [], note: '', skipped: '', error: null, ...o });
const press = async (page: FakeNode, name: string) => { const n = page.all().find((x) => x.tagName === 'BUTTON' && x.text === name) as any; assert.ok(n, `a button that says ${name}`); n.fire('click'); for (let k = 0; k < 4; k++) await tick(); };
test('the Loop: the brief is one list for all goals, what it recommends stands first, and what goes against something settled says so before the press', async () => {
  const loop = await load('loop.js');
  loop.leave();
  loop.show(loopCtx(), null);
  const against = idea({ id: 'x', state: 'found', title: 'Mail everyone', rec: false, before: { id: 'f1', text: 'Never mail a customer without my OK.', against: true } }), good = idea({ id: 'y', state: 'found', title: 'Four fields', rec: true, place: { machine: 'm1', t3Project: 'p1' }, created_at: Date.now() - 9e6 }), post = idea({ id: 'z', kind: 'words', state: 'found', title: 'Show the undo' });
  const c = loopCtx({ ideas: [against, good, post], looks: [lookOf({ findings: [finding(), finding({ says: 'Kept already.', fact: 'f2' }), finding({ says: 'Is an idea.', idea: 'y' })] })], none: [{ id: 'n1', url: null, who: 'example_max', mine: false, source: 'x', text: 'Ten hooks', why: 'No numbers.', look: 'l1', at: Date.now(), ref: null, from: '@example_max' }] }), page = loop.page(c) as FakeNode, said = words(page);
  assert.match(said, /Two to test, one to save, one to post/);
  assert.ok(said.indexOf('Four fields') < said.indexOf('Mail everyone') && /goes against something you settled/.test(said) && /Never mail a customer/.test(said));
  assert.ok(!/Kept already|Is an idea\./.test(said), 'what was answered is not asked again');
  await press(page, 'Nothing for you1');
  assert.match(words(loop.page(c) as FakeNode), /Ten hooks[\s\S]*No numbers\./);
  loop.leave();
  loop.show(c, null);
});
test('the Loop: what was answered in the brief stays where it was, with what became of it, until the owner leaves', async () => {
  const loop = await load('loop.js'), i = idea({ id: 'y', state: 'found', title: 'Four fields', rec: true, place: { machine: 'm1', t3Project: 'p1' } }), c = loopCtx({ ideas: [i, idea({ id: 'q', state: 'found', title: 'Another' })], looks: [lookOf()] });
  replies['loop/queue'] = { state: 'queued', when: null, seen: 'v2' };
  calls.length = 0;
  c.load = async () => { Object.assign(i, { state: 'queued', ord: 1, queued_at: 1 }); c.S.data.loop.next = ['y']; };
  await press(loop.page(c) as FakeNode, 'Queue it');
  assert.deepEqual(calls, [{ path: 'loop/queue', body: { id: 'y', seen: 'v1' } }]);
  const said = words(loop.page(c) as FakeNode);
  assert.match(said, /One to test/);
  assert.match(said, /Four fields[\s\S]*In the queue[\s\S]*Another/, 'in its place');
  assert.match(said, /Every night is off/);
  loop.leave();
  assert.ok(!/In the queue\n/.test(words(loop.page(c) as FakeNode)));
});
test('F24: nothing is settled with ways to ask that the owner did not see', async () => {
  const bank = await load('bank.js'), sug = fact({ id: 's9', status: 'suggested', level: 'agent', kind: 'decision', subject: 'Backup time', statement: 'Backups run at 03:00', standing: null }), submit = () => layer.all().find((n) => n.tagName === 'BUTTON' && n.type === 'submit')!;
  const path = 'asks?fact=s9';
  let ok = false;
  replies[path] = () => (ok ? { status: 200, json: { asks: ['When is the nightly snapshot?'], rev: 'r1' } } : { status: 500, json: { error: 'No.' } });
  layer.kids.length = 0;
  calls.length = 0;
  bank.settle(bankCtx(), sug);
  await flush();
  const used = calls.find((c) => c.path.startsWith('asks'))!.path;
  assert.equal(used, path);
  assert.equal(submit().disabled, true, 'not before they are here');
  // Enter in a box sends a form too, whatever the button says.
  layer.all().find((n) => n.tagName === 'FORM')!.fire('submit');
  await flush();
  assert.ok(!calls.some((c) => c.path === 'bank/settle'), 'and Enter settles nothing either');
  ok = true;
  await press(layer, 'Try again');
  assert.equal(submit().disabled, false);
  assert.match(layer.text, /When is the nightly snapshot\?|Other ways to ask/);
  replies['bank/settle'] = fact({ id: 's9' });
  calls.length = 0;
  layer.all().find((n) => n.tagName === 'FORM')!.fire('submit');
  await flush();
  const body = calls.find((c) => c.path === 'bank/settle')!.body as Record<string, unknown>;
  assert.deepEqual([body.asks, body.asksRev], [['When is the nightly snapshot?'], 'r1'], 'and what was seen is what is sent');
  delete replies['bank/settle'];
});
test('F27: after a Forget the open brief shows nothing from before it, also not what was just answered', async () => {
  const loop = await load('loop.js'), i = idea({ id: 'y', state: 'found', title: 'Four fields', rec: true, place: { machine: 'm1', t3Project: 'p1' }, evidence: [{ source: 'Bot', quote: 'Harrowgate is leaving', checked: 'could not check' }] }), c = loopCtx({ ideas: [i], looks: [lookOf()], forgets: 1 });
  loop.leave();
  loop.show(c, null);
  replies['loop/queue'] = { state: 'queued', when: null, seen: 'v2' };
  c.load = async () => { Object.assign(i, { state: 'queued', ord: 1, queued_at: 1 }); };
  await press(loop.page(c) as FakeNode, 'Queue it');
  assert.match((loop.page(c) as FakeNode).text, /Harrowgate/);
  // Gone from the server, on another screen, and nothing was pressed here.
  Object.assign(c.S.data.loop, { ideas: [] });
  assert.match((loop.page(c) as FakeNode).text, /Answered/, 'its place is still held');
  assert.ok(!/Harrowgate|Four fields/.test((loop.page(c) as FakeNode).text), 'what is gone there is not kept here');
  Object.assign(c.S.data.loop, { forgets: 2 });
  assert.ok(!/In the queue|Answered/.test((loop.page(c) as FakeNode).text), 'and after a Forget not even its place');
  loop.leave();
});
test('F27 and G20: a press for several that spans a Forget says how many, and names nothing that is gone', async () => {
  const loop = await load('loop.js'), one = (id: string, title: string) => idea({ id, state: 'found', title, rec: true, place: { machine: 'm1', t3Project: 'p1' } }), c = loopCtx({ ideas: [one('a', 'Harrowgate one'), one('b', 'Harrowgate two'), one('c', 'Kept words')], looks: [lookOf()], forgets: 1 });
  loop.leave();
  loop.show(c, null);
  let n = 0;
  replies['loop/queue'] = () => (++n === 2 ? { status: 409, json: { error: 'You settled this after you approved it: Harrowgate pays late.' } } : { status: 200, json: { state: 'queued', when: null, seen: 'v2' } });
  // The Forget lands while the presses are on their way. The next read has it.
  c.load = async () => { Object.assign(c.S.data.loop, { ideas: [Object.assign(one('c', 'Kept words'), { state: 'queued', ord: 1, queued_at: 1 })], forgets: 2 }); };
  await press(loop.page(c) as FakeNode, 'Queue the 3 it recommends');
  const said = (loop.page(c) as FakeNode).text;
  assert.match(said, /Two queued: One of them; Kept words/);
  assert.match(said, /One was not: One of them/);
  assert.ok(!/Harrowgate/.test(said), said);
  // The next Forget takes the receipt with it.
  Object.assign(c.S.data.loop, { forgets: 3 });
  assert.ok(!/Two queued/.test((loop.page(c) as FakeNode).text));
  // The page may have been drawn with the Forget already, while the last press was still on its way.
  Object.assign(c.S.data.loop, { ideas: [one('a', 'Harrowgate one'), one('b', 'Harrowgate two')], forgets: 3 });
  n = 0;
  replies['loop/queue'] = () => { if (++n === 2) { Object.assign(c.S.data.loop, { ideas: [], forgets: 4 }); loop.page(c); } return n === 1 ? { status: 409, json: { error: 'You settled this after you approved it: Harrowgate pays late.' } } : { status: 200, json: { state: 'queued', when: null, seen: 'v2' } }; };
  c.load = async () => {};
  await press(loop.page(c) as FakeNode, 'Queue the 2 it recommends');
  assert.match((loop.page(c) as FakeNode).text, /One queued: One of them.*One was not: One of them/);
  assert.ok(!/Harrowgate/.test((loop.page(c) as FakeNode).text));
  loop.leave();
  delete replies['loop/queue'];
});
test('F27 and G20: a receipt from before a Forget is gone with the next read, and without one it reads the names anew', async () => {
  const loop = await load('loop.js'), one = (id: string, title: string) => idea({ id, state: 'found', title, rec: true, place: { machine: 'm1', t3Project: 'p1' } }), c = loopCtx({ ideas: [one('a', 'Harrowgate one'), one('b', 'Second')], looks: [lookOf()] });
  loop.leave();
  loop.show(c, null);
  let n = 0;
  replies['loop/queue'] = () => (++n === 2 ? { status: 409, json: { error: 'It moved on.' } } : { status: 200, json: { state: 'queued', when: null, seen: 'v2' } });
  await press(loop.page(c) as FakeNode, 'Queue the 2 it recommends');
  assert.match((loop.page(c) as FakeNode).text, /One queued: Harrowgate oneOne was not: Second \(It moved on\.\)/);
  c.S.data.loop.ideas[0].title = 'Called something else';
  assert.match((loop.page(c) as FakeNode).text, /One queued: Called something else/);
  Object.assign(c.S.data.loop, { forgets: 1 });
  assert.ok(!/One queued/.test((loop.page(c) as FakeNode).text));
  loop.leave();
  delete replies['loop/queue'];
});
test('F27 and G20: an idea fetched by its name is asked for again after a Forget, and a late answer from before it is dropped', async () => {
  const loop = await load('loop.js'), c = loopCtx({ ideas: [idea({})] }), at = 'idea?id=far';
  loop.leave();
  replies[at] = idea({ id: 'far', title: 'Harrowgate, last spring', state: 'no' });
  loop.show(c, 'far');
  loop.page(c);
  await tick();
  assert.match((loop.page(c) as FakeNode).text, /Harrowgate/);
  // Forgotten, left and opened again: it is not drawn from what was kept here.
  replies[at] = () => ({ status: 404, json: { error: 'That idea is not here any more.' } });
  Object.assign(c.S.data.loop, { forgets: 1 });
  calls.length = 0;
  assert.ok(!/Harrowgate/.test((loop.page(c) as FakeNode).text));
  await tick();
  assert.deepEqual(calls.map((x) => x.path), [at], 'asked for again');
  assert.match((loop.page(c) as FakeNode).text, /That one is gone/);
  // An answer that was on its way when the Forget came, with the page drawn in between and without.
  for (const [n, drawn] of [[2, false], [3, true]] as const) {
    loop.leave();
    let send = (_: unknown) => {};
    replies[at] = () => new Promise((r) => { send = r; });
    loop.show(c, 'far');
    loop.page(c);
    await tick();
    const late = send;
    replies[at] = () => ({ status: 404, json: { error: 'That idea is not here any more.' } });
    Object.assign(c.S.data.loop, { forgets: n });
    if (drawn) { loop.page(c); await tick(); }
    late({ status: 200, json: idea({ id: 'far', title: 'Harrowgate, last spring', state: 'no' }) });
    await tick();
    assert.ok(!/Harrowgate/.test((loop.page(c) as FakeNode).text), `drawn in between: ${drawn}`);
    await tick();
    assert.match((loop.page(c) as FakeNode).text, /That one is gone/);
  }
  loop.leave();
  loop.show(c, null);
  delete replies[at];
});
test('F36: on the day something is out nobody asks whether it helped, and what cannot be told has no button for it', async () => {
  const loop = await load('loop.js'), names = (o: Record<string, unknown>) => { const c = loopCtx({ ideas: [idea({ state: 'told', shipped_at: Date.now(), told_at: Date.now(), tell: { no: null }, asks: Date.now() + 2 * 86_400_000, ...o })] }); loop.show(c, 'i1'); return (loop.page(c) as FakeNode).all().filter((n) => n.tagName === 'BUTTON').map((n) => n.text); };
  assert.ok(!names({}).some((x) => /^(Yes|No)$/.test(x)));
  assert.ok(names({ asks: Date.now() - 1 }).includes('Yes'));
  assert.ok(names({}).includes('Tell people') && !names({ tell: null }).includes('Tell people'));
  loop.leave();
  loop.show(loopCtx(), null);
});
// F37, Tab into an answer, is tested with real keys in screens-c.test.ts.
