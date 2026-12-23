// The Loop's screens inside the real frame (app.js), on a small stand-in for a browser that has focus, keys and a page. A made-up server answers, and it refuses an old version as the real one does. Made-up data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { takesSeveral } from './several.ts';

/* ---- a small browser: elements, selectors, events that travel, focus, Tab, Enter and dialogs ---- */
type Ev = { type: string; target: El; currentTarget: unknown; defaultPrevented: boolean; stopped: boolean; dead: boolean; preventDefault(): void; stopPropagation(): void; stopImmediatePropagation(): void; [k: string]: unknown };
type Fn = (e: Ev) => unknown;
const g = globalThis as Record<string, any>;
const heard: { type: string; fn: Fn; capture: boolean }[] = [];
let active: El | null = null;
const camel = (s: string) => s.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
class El {
  tagName: string;
  kids: (El | string)[] = [];
  parentNode: El | null = null;
  on: Record<string, Fn[]> = {};
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  style = { setProperty() {}, getPropertyValue: () => '' };
  id = ''; className = ''; value = ''; type = ''; title = ''; placeholder = ''; href = ''; name = ''; autocomplete = ''; innerHTML = '';
  hidden = false; disabled = false; checked = false; required = false; readOnly = false; open = false; spellcheck = true; draggable: unknown = false;
  rows = 0; maxLength = 0; width = 0; height = 0; clientWidth = 0; clientHeight = 0; scrollTop = 0; content = '';
  tabIndex = 0;
  back: El | null = null;
  constructor(name: string) { this.tagName = name.toUpperCase(); if (name === 'button') this.type = 'submit'; }
  addEventListener(type: string, fn: Fn) { (this.on[type] ??= []).push(fn); }
  append(...k: (El | string)[]) { for (const x of k) { if (x instanceof El) { x.remove(); x.parentNode = this; } this.kids.push(x); } }
  replaceChildren(...k: (El | string)[]) { for (const x of this.kids) if (x instanceof El) x.parentNode = null; this.kids = []; this.append(...k); }
  remove() { const p = this.parentNode; if (p) { p.kids.splice(p.kids.indexOf(this), 1); this.parentNode = null; } }
  setAttribute(k: string, v: string) { if (k.startsWith('data-')) this.dataset[camel(k.slice(5))] = String(v); else if (k === 'class') this.className = String(v); else { this.attrs[k] = String(v); if (k === 'tabindex') this.tabIndex = Number(v); } }
  getAttribute(k: string) { return k.startsWith('data-') ? this.dataset[camel(k.slice(5))] ?? null : this.attrs[k] ?? null; }
  removeAttribute(k: string) { delete this.attrs[k]; }
  get isConnected(): boolean { let e: El = this; while (e.parentNode) e = e.parentNode; return e === body; }
  get textContent(): string { return this.kids.map((k) => (k instanceof El ? k.textContent : k)).join(''); }
  set textContent(v: string) { this.replaceChildren(v); }
  get classList() { const has = (c: string) => this.className.split(' ').includes(c); return { add: (c: string) => { if (!has(c)) this.className = `${this.className} ${c}`.trim(); }, remove: (c: string) => { this.className = this.className.split(' ').filter((x) => x !== c).join(' '); }, contains: has, toggle: (c: string, on = !has(c)) => { if (on !== has(c)) this.className = on ? `${this.className} ${c}` : this.className.split(' ').filter((x) => x !== c).join(' '); } }; }
  all(): El[] { return this.kids.flatMap((k) => (k instanceof El ? [k, ...k.all()] : [])); }
  contains(e: unknown): boolean { for (let x = e as El | null; x; x = x.parentNode) if (x === this) return true; return false; }
  matches(sel: string): boolean { return sel.split(/,(?![^[]*\])/).some((s) => one(this, s.trim())); }
  closest(sel: string): El | null { for (let x: El | null = this; x; x = x.parentNode) if (x.matches(sel)) return x; return null; }
  querySelectorAll(sel: string): El[] { return this.all().filter((e) => e.matches(sel)); }
  querySelector(sel: string): El | null { return this.querySelectorAll(sel)[0] ?? null; }
  focus() { if (this.isConnected && !this.disabled) active = this; }
  blur() { if (active === this) active = null; }
  getContext() { return new Proxy({}, { get: () => () => ({ addColorStop() {} }), set: () => true }); }
  getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; }
  scrollIntoView() {}
  setSelectionRange() {}
  showPopover() {}
  hidePopover() {}
  showModal() { this.open = true; this.back = active; spots(this)[0]?.focus(); }
  close() { if (!this.open) return; this.open = false; this.back?.focus(); setTimeout(() => (this.on.close ?? []).forEach((f) => f({ type: 'close', target: this, currentTarget: this } as unknown as Ev)), 0); }
}
/** One selector without commas: names, .class, #id, [attr], [attr=value], :not() of those, and an ancestor before a space. */
function one(e: El, sel: string): boolean {
  const cut = sel.search(/\s(?![^[]*\])/);
  if (cut > 0) { const last = sel.slice(sel.lastIndexOf(' ') + 1), up = sel.slice(0, sel.lastIndexOf(' ')); return one(e, last) && !!e.parentNode?.closest(up); }
  let rest = sel;
  const name = /^[a-z0-9*]+/i.exec(rest)?.[0];
  if (name) { if (name !== '*' && e.tagName !== name.toUpperCase()) return false; rest = rest.slice(name.length); }
  while (rest) {
    let m;
    if ((m = /^\.([\w-]+)/.exec(rest))) { if (!e.className.split(' ').includes(m[1]!)) return false; }
    else if ((m = /^#([\w-]+)/.exec(rest))) { if (e.id !== m[1]) return false; }
    else if ((m = /^\[([\w-]+)(?:=(?:"([^"]*)"|([^\]]*)))?\]/.exec(rest))) { const v = m[1]!.startsWith('data-') ? e.getAttribute(m[1]!) : m[1] === 'type' ? e.type : e.attrs[m[1]!] ?? null, want = m[2] ?? m[3]; if (v === null || v === undefined || (want !== undefined && v !== want)) return false; }
    else if ((m = /^:not\(([^)]*)\)/.exec(rest))) { if (one(e, m[1]!)) return false; }
    else if ((m = /^:[\w-]+/.exec(rest))) return false;
    else throw new Error(`This stand-in does not know the selector ${sel}`);
    rest = rest.slice(m[0].length);
  }
  return true;
}
const body = new El('body'), html = new El('html');
/** What Tab stops at, in the order of the page. */
const spots = (root: El) => root.all().filter((e) => (['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY'].includes(e.tagName) || (e.tagName === 'A' && e.href) || e.attrs.tabindex !== undefined) && !e.disabled && e.tabIndex >= 0 && !e.closest('[hidden]') && !hid(e));
const hid = (e: El): boolean => { for (let x: El | null = e; x; x = x.parentNode) { if (x.hidden) return true; if (x.parentNode?.tagName === 'DETAILS' && !x.parentNode.open && x.tagName !== 'SUMMARY') return true; } return false; };
const focused = (): El => (active?.isConnected ? active : body);
function send(target: El, type: string, o: Record<string, unknown> = {}): Ev {
  const e: Ev = { type, target, currentTarget: null, defaultPrevented: false, stopped: false, dead: false, preventDefault() { e.defaultPrevented = true; }, stopPropagation() { e.stopped = true; }, stopImmediatePropagation() { e.stopped = e.dead = true; }, ...o };
  const run = (fns: Fn[], at: unknown) => { for (const f of fns) if (!e.dead) { e.currentTarget = at; f(e); } };
  run(heard.filter((h) => h.type === type && h.capture).map((h) => h.fn), globalThis);
  for (let x: El | null = target; x && !e.stopped; x = x.parentNode) run(x.on[type] ?? [], x);
  if (!e.stopped) run(heard.filter((h) => h.type === type && !h.capture).map((h) => h.fn), globalThis);
  return e;
}
/** One real press of a key: the event travels, and only if nobody stopped it the browser does what it does. */
function key(k: string, o: { shiftKey?: boolean; ctrlKey?: boolean; repeat?: boolean } = {}): Ev {
  const at = focused(), e = send(at, 'keydown', { key: k, ...o });
  if (e.defaultPrevented) return e;
  if (k === 'Enter' && at.tagName === 'BUTTON' && !at.disabled) send(at, 'click');
  else if (k === 'Enter' && at.tagName === 'INPUT') { const f = at.closest('form'); if (f) send(f, 'submit'); }
  else if (k === 'Tab') {
    const box = body.querySelectorAll('dialog').filter((d) => d.open).at(-1) ?? body, all = spots(box), n = all.indexOf(at);
    all[(n + (o.shiftKey ? -1 : 1) + all.length) % all.length]?.focus();
  } else if (k === 'Escape') body.querySelectorAll('dialog').filter((d) => d.open).at(-1)?.close();
  return e;
}
function tap(e: El) { if (e.disabled) return; send(e, 'pointerdown'); e.focus(); send(e, 'pointerup'); send(e, 'click'); }
const type = (e: El, text: string) => { e.focus(); e.value = text; send(e, 'input'); };

const later = setTimeout;
g.setTimeout = (f: () => void, ms = 0) => { const t = later(f, ms); if (ms > 1000) t.unref(); return t; };
g.setInterval = () => 0;
g.requestAnimationFrame = () => 0;
g.Node = El;
g.addEventListener = (t: string, fn: Fn, o?: unknown) => heard.push({ type: t, fn, capture: o === true || (o as { capture?: boolean })?.capture === true });
g.dispatchEvent = () => true;
g.window = globalThis;
g.innerWidth = 1200;
g.scrollTo = () => {};
g.devicePixelRatio = 1;
g.matchMedia = () => ({ matches: false, addEventListener() {} });
g.getComputedStyle = () => ({ getPropertyValue: () => '' });
g.history = { pushState() {}, replaceState() {} };
g.location = { hostname: 'localhost', origin: 'http://localhost', hash: '#loop', pathname: '/', search: '' };
g.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} };
g.EventSource = class { close() {} };
g.document = { createElement: (n: string) => new El(n), createElementNS: (_: string, n: string) => new El(n), documentElement: html, body, hidden: false, querySelector: (q: string) => body.querySelector(q), querySelectorAll: (q: string) => body.querySelectorAll(q), addEventListener() {} };
Object.defineProperty(g.document, 'activeElement', { get: focused });
for (const [tag, id] of [['meta', ''], ['canvas', 'scene'], ['div', 'app'], ['div', 'layer'], ['div', 'toasts']] as const) { const e = new El(tag); e.id = id; if (tag === 'meta') e.attrs.name = 'theme-color'; body.append(e); }

/* ---- a made-up server: it keeps the ideas, and every action names the version it is about ---- */
type Row = Record<string, any>;
const calls: { path: string; body: Row | undefined }[] = [];
/** What a test answers itself, before the made-up server is asked. */
const replies: Record<string, (b: Row) => { status?: number; json: unknown } | Promise<{ status?: number; json: unknown }>> = {};
const OLD = 'It has moved on since you looked.';
const NOW = Date.now();
const goal = (o: Row = {}): Row => ({ id: 'a1', rev: 3, kind: 'build', title: 'A better shop', look: '', proof: '', machine: 'm1', t3_project: 'p1', repo: null, active: true, open: false, auto: false, looking: null, looked_at: null, helper: null, queued: 0, asked: null, sources: [], shelf: { name: 'Shop', paused: false }, ...o });
const idea = (o: Row = {}): Row => ({ id: 'i1', v: 1, kind: 'build', format: null, title: 'An idea', what: 'What it is', why: 'Why', hopes: 'More', state: 'found', said: null, worth: null, public: false, aim: 'a1', goal: 'A better shop', repo: null, evidence: [{ source: 'a.example', url: 'https://a.example/', quote: 'measured', checked: 'found on the page' }], shown: true, trial: null, tries: [], again: null, work: null, stuck: null, place: { machine: 'm1', t3Project: 'p1' }, shelf: { name: 'Shop', paused: false }, task: null, pr: null, piece: null, untold: null, tell: null, asks: null, stars: null, before: null, rec: true, look: null, ord: null, by: null, holds: null, fact: null, owed: null, since: 1, queued_at: null, created_at: NOW - 1000, tried_at: null, decided_at: null, shipped_at: null, told_at: null, done_at: null, ...o });
const finding = (o: Row = {}): Row => ({ v: 1, lid: 'l1', n: 0, at: NOW, says: 'Somebody measured this.', means: 'Yours could too.', rec: true, goal: 'a1', url: 'https://a.example/', source: 'a.example', quote: 'measured', checked: 'found on the page', shelf: { name: 'Shop', paused: false }, ...o });
let w: Row;
/** A test that cares which part of the long lists was asked for. */
let partly: ((path: string) => Row) | null = null;
const world = (o: Row = {}) => { w = { on: false, hour: 2, cap: 6, left: 6, tonight: null, ideas: [], ended: [], finds: [], none: [], moves: [], news: [], old: [], looks: [], waits: [], aims: [goal()], forgets: 0, next: null, blocked: null, queueSeen: 'q1', when: null, ...o }; partly = null; calls.length = 0; for (const k of Object.keys(replies)) delete replies[k]; };
const seen = (x: Row) => `${x.id ?? `${x.lid}#${x.n}`}.v${x.v}`;
const view = (x: Row) => ({ ...x, seen: seen(x) });
const list = () => {
  const all = [...w.ideas, ...w.ended], q = all.filter((i: Row) => i.state === 'queued');
  return { on: w.on, hour: w.hour, cap: w.cap, left: w.left, tonight: w.tonight, days: 14, sorting: null, fresh: 0, bot: null, laps: { n: 0, days: null, worth: 0 }, projects: [{ machine: 'm1', id: 'p1', title: 'Shop', repo: null }], repos: [], forgets: w.forgets, waits: w.waits, moves: w.moves, finds: w.finds, none: w.none, aims: w.aims, blocked: w.blocked, queueSeen: w.queueSeen, next: w.next ?? (w.blocked ? [] : q.filter((i: Row) => !i.holds).slice(0, 2).map((i: Row) => i.id)),
    ideas: all.filter((i: Row) => !['no', 'later', 'done'].includes(i.state)).map(view), ended: all.filter((i: Row) => ['no', 'later', 'done'].includes(i.state)).map(view), endedTotal: 0,
    looks: w.looks.map((l: Row) => ({ aim: null, goal: '', at: Date.now(), night: false, read: 4, made: [], note: '', skipped: '', error: null, ...l, findings: [...w.news, ...w.old, ...(l.findings ?? [])].filter((f: Row) => f.lid === l.id).sort((a: Row, b: Row) => a.n - b.n).map(view) })),
    news: w.news.filter((f: Row) => !f.fact && !f.said && !f.idea).map(view), old: w.old.filter((f: Row) => !f.fact && !f.said && !f.idea).map(view) };
};
const TO: Record<string, (i: Row, b: Row) => void> = {
  queue: (i) => { i.state = 'queued'; i.ord = i.ord ?? w.ideas.indexOf(i); i.queued_at = 1; i.by = 'You'; i.holds = null; }, unqueue: (i) => { i.state = 'found'; }, try: (i) => { i.state = 'trying'; }, again: (i) => { i.state = 'trying'; }, keep: (i) => { i.state = 'building'; }, later: (i) => { i.state = 'later'; }, no: (i, b) => { i.was = i.state; i.state = 'no'; i.said = b.why ?? null; }, back: (i) => { i.state = i.was ?? 'found'; }, stop: (i) => { i.was = 'building'; i.state = 'no'; }, end: (i) => { i.state = 'done'; }, shipped: (i) => { i.state = 'shipped'; }, tell: () => {},
};
async function serve(path: string, b: Row): Promise<{ status?: number; json: unknown }> {
  if (path === 'me') return { json: { paired: false } };
  if (path.startsWith('loop?')) return { json: partly?.(path) ?? structuredClone(list()) };
  if (path === 'github') return { json: { repos: [], roads: [], key: false, projects: [] } };
  const verb = /^loop\/(\w+)$/.exec(path)?.[1] ?? '', all = [...w.ideas, ...w.ended], old = { status: 409, json: { error: OLD } };
  if (TO[verb]) {
    const i = all.find((x) => x.id === b.id);
    if (!i || b.seen !== seen(i)) return old;
    TO[verb](i, b);
    i.v++;
    return { json: { state: i.state, when: verb === 'queue' ? w.when : undefined, seen: seen(i) } };
  }
  if (verb === 'remember' || verb === 'skip') {
    const f = [...w.news, ...w.old].find((x: Row) => x.lid === b.id && x.n === b.n);
    if (!f || b.seen !== seen(f)) return old;
    if (verb === 'skip') { if (b.on === false) delete f.said; else f.said = 'skip'; } else f.fact = 'f1';
    f.v++;
    return { json: { seen: seen(f) } };
  }
  if (path.startsWith('idea?')) return { json: view(all.find((x) => path.endsWith(x.id))!) };
  return { json: {} };
}
g.fetch = async (url: string, o?: { body?: string }) => {
  const path = String(url).slice(5), b = o?.body ? JSON.parse(o.body) : undefined;
  calls.push({ path, body: b });
  const r = await (replies[path] ? replies[path](b ?? {}) : serve(path, b ?? {})), status = r.status ?? 200;
  return { ok: status < 400, status, json: async () => r.json };
};
takesSeveral();

const load = (f: string): Promise<any> => import(pathToFileURL(new URL(`../web/${f}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href);
const app = await load('app.js'), loop = await load('loop.js');
const rest = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => later(r, 1)); };
await rest();
app.S.me = { paired: true, version: '1', settings: { look: 'binary', mode: 'dark', motion: false, blocks: true } };
const ctx = { S: app.S, go: app.go, render: app.render, load: app.load, openTask() {}, openPiece() {} };
/** Opens the Loop on this, as somebody would who comes from another screen. */
async function enter(o: Row, on: string | null = null) {
  for (const d of body.querySelectorAll('dialog')) d.remove();
  body.querySelector('#toasts')!.replaceChildren();
  world(o);
  active = null;
  loop.leave();
  loop.show(ctx, on);
  await app.load('loop', 'github');
  await rest();
  calls.length = 0;
}
const page = () => body.querySelector('#v-page')!, text = () => page().textContent, toasts = () => body.querySelector('#toasts')!.textContent;
const buttons = (root: El = body) => root.querySelectorAll('button'), named = (name: string, root: El = page()): El => { const b = buttons(root).find((x) => x.textContent === name || x.attrs['aria-label'] === name); assert.ok(b, `a button that says ${name}, in: ${root.textContent.slice(0, 900)}`); return b; };
const enterOn = async (name: string, root?: El) => { named(name, root).focus(); key('Enter'); await rest(); };
const row = (k: string) => page().querySelectorAll('[data-row]').find((r) => r.dataset.row === k)!;
const sentTo = (path: string) => calls.filter((c) => c.path === path).map((c) => c.body);
const at = () => focused().textContent;
/** The keyboard is exactly here. Says where it is instead, in a few words and not as a whole page. */
const stands = (e: El, why = 'the keyboard') => assert.ok(focused() === e, `${why}: it stands on ${focused().tagName} "${at().slice(0, 80)}"`);
const asked = () => calls.filter((c) => c.path.startsWith('idea?'));

/* ---- G26: a press that takes its own button away ---- */
test('the server puts into the page what these screens ask for to begin with, in the same words', async () => {
  const { OPENING } = await import('../src/app.ts');
  for (const [t, q] of Object.entries(OPENING)) assert.equal(app.words(t), q, t);
});

test('G26: Enter on an answer in the brief leaves the keyboard on what replaced it, there and back', async () => {
  await enter({ ideas: [idea({ id: 'y', title: 'Four fields' }), idea({ id: 'z', title: 'Another', created_at: 5 })] });
  await enterOn('Queue it', row('y'));
  assert.equal(at(), 'Take it out');
  assert.equal(focused().closest('[data-row]')!.dataset.row, 'y');
  key('Enter');
  await rest();
  assert.equal(at(), 'Queue it');
  assert.equal(focused().closest('[data-row]')!.dataset.row, 'y');
  await enterOn('Skip', row('y'));
  assert.equal(at(), 'Undo');
  key('Enter');
  await rest();
  assert.equal(w.ideas[0].state, 'found');
  assert.equal(focused().closest('[data-row]')!.dataset.row, 'y');
});
test('G26: with nothing to press left in its row the keyboard goes to the next one that asks something, and a second Enter answers nothing', async () => {
  await enter({ news: [finding(), finding({ n: 1, says: 'Second.' }), finding({ n: 2, says: 'Third.' })], looks: [{ id: 'l1' }] }, 'brief');
  await enterOn('Save to Shop', row('l1#0'));
  stands(row('l1#1'), 'the next row itself');
  const n = calls.length;
  key('Enter');
  await rest();
  assert.equal(calls.length, n, 'nothing that was not read is answered');
  // It stays there when the page is drawn again, and Tab goes on into the row.
  app.render();
  stands(row('l1#1'));
  // The last one: back up to the one that is still open.
  await enterOn('Save to Shop', row('l1#2'));
  stands(row('l1#1'));
});
test('G26: a press for several goes to its receipt if there is one, and from there to what is still open', async () => {
  await enter({ ideas: [idea({ id: 'a', title: 'First' }), idea({ id: 'b', title: 'Second', created_at: 5 })] });
  w.ideas[1].v = 9; // changed since it was drawn
  await enterOn('Queue the 2 it recommends');
  assert.ok(focused().className.includes('receipt'), at());
  assert.match(at(), /One queued: First.*One was not: Second \(It has moved on since you looked\.\)/);
  await enterOn('Close', page().querySelector('.receipt')!);
  stands(row('b'));
});
test('G26: in the queue, the place of one taken out goes to the next, and a button that went off to the one beside it', async () => {
  const q = (id: string, ord: number) => idea({ id, title: `Idea ${id}`, state: 'queued', ord, by: 'You' });
  await enter({ ideas: [q('a', 1), q('b', 2), q('c', 3)] }, 'brief');
  replies['loop/order'] = (b) => { const [x, y] = [w.ideas.find((i: Row) => i.id === b.id), w.ideas.find((i: Row) => i.ord === w.ideas.find((j: Row) => j.id === b.id).ord + (b.up ? -1 : 1))]; [x.ord, y.ord] = [y.ord, x.ord]; return { json: {} }; };
  await enterOn('Later: Idea b');
  assert.equal(focused().attrs['aria-label'], 'Earlier: Idea b', 'it is the last one now, so Later is off');
  await enterOn('Take out: Idea a');
  stands(row('q:c'));
});
test('G26: nobody who was somewhere else is moved', async () => {
  await enter({ ideas: [idea({ id: 'y', title: 'Four fields' })] });
  let go = () => {};
  replies['loop/queue'] = async (b) => { await new Promise<void>((r) => { go = r; }); delete replies['loop/queue']; return serve('loop/queue', b); };
  tap(named('Queue it', row('y')));
  await rest();
  const box = page().querySelector('textarea')!;
  box.focus();
  go();
  await rest();
  assert.equal(focused().dataset.keep, 'lp:in', 'they had gone on to typing');
  assert.match(text(), /Take it out/);
  active = null;
  await app.load('loop');
  stands(body, 'and nothing takes the focus on its own');
  // Somebody reading a link of it is not sent to a button either.
  row('y').querySelector('a')!.focus();
  assert.equal(focused().tagName, 'A');
  await app.load('loop');
  stands(body);
});
test('G26: a key that is held down presses once', async () => {
  await enter({ ideas: [idea({ id: 'y' })] });
  named('Queue it', row('y')).focus();
  key('Enter');
  await rest();
  for (let i = 0; i < 5; i++) { key('Enter', { repeat: true }); await rest(); }
  assert.deepEqual(calls.filter((c) => c.path.startsWith('loop/')).map((c) => c.path), ['loop/queue']);
  assert.equal(w.ideas[0].state, 'queued');
});
test('G26: on a card, No leads to the reasons, Cancel back to No, and Keep it to the next one that waits', async () => {
  const done = { worked: 'yes', summary: 'It works.', before: 74, after: 31, unit: 'seconds', better: 'lower' };
  await enter({ ideas: [idea({ id: 'a', title: 'First', state: 'ready', trial: done }), idea({ id: 'b', title: 'Second', state: 'ready', trial: done })] });
  await enterOn('No');
  assert.equal(at(), 'Too big');
  await enterOn('Cancel');
  assert.equal(at(), 'No');
  await enterOn('Keep it');
  stands(row('card:b'));
  key('Enter');
  await rest();
  assert.equal(w.ideas[1].state, 'ready', 'the second one was not said yes to by the same Enter');
});
test('G26: a dialog gives the keyboard back, also when the page was drawn again behind it', async () => {
  await enter({ ideas: [idea({ id: 'y', title: 'Four fields' })] });
  await enterOn('Something else', row('y'));
  assert.ok(focused().closest('dialog'));
  await app.load('loop');
  key('Escape');
  await rest();
  assert.equal(at(), 'Something else');
  assert.ok(focused().isConnected);
  // Somebody else queued it meanwhile: the button is gone, its row is not.
  await enterOn('Something else', row('y'));
  TO.queue!(w.ideas[0], {});
  w.ideas[0].v++;
  replies['loop/place'] = () => ({ json: { id: 'y', state: 'queued', when: null, seen: seen(w.ideas[0]) } });
  body.querySelectorAll('dialog button').find((b) => b.dataset.f === 'pltest')!.focus();
  key('Enter');
  await rest();
  assert.equal(at(), 'Take it out');
  // And if the row it was opened from is gone behind it, Escape leads to the next one.
  await enter({ news: [finding(), finding({ n: 1, says: 'Second.' })], looks: [{ id: 'l1' }] }, 'brief');
  await enterOn('Something else', row('l1#0'));
  Object.assign(w.news[0], { said: 'skip', v: 2 });
  await app.load('loop');
  key('Escape');
  await rest();
  stands(row('l1#1'));
});

/* ---- Ctrl K asks at once ---- */
test('Ctrl K asks with the first letters, one question at a time, and Enter is about the words that stand there', async () => {
  await enter({});
  const k = () => body.querySelector('dialog.pal')!, q = () => k().querySelector('input')!, open: (() => void)[] = [], went: string[] = [], none = { pieces: [], tests: [], episodes: [], heard: [], ideas: [], github: [], memory: [] };
  const answer = (word: string) => () => new Promise<any>((ok) => { went.push(word); open.push(() => ok({ json: { ...none, tasks: [{ machine: 'm1', thread_id: word, title: `Task about ${word}`, status: 'running' }] } })); });
  for (const w of ['sh', 'sho', 'shop', 'shops']) replies[`find?q=${w}`] = answer(w);
  key('k', { ctrlKey: true });
  type(q(), 'sh');
  type(q(), 'sho');
  type(q(), 'shop');
  assert.deepEqual(went, ['sh'], 'no clock to wait for, and one at a time');
  open.shift()!();
  await rest();
  assert.deepEqual(went, ['sh', 'shop'], 'then what stands there now, and nothing in between');
  assert.doesNotMatch(k().textContent, /Task about sh\b/, 'an answer to fewer letters is not shown');
  open.shift()!();
  await rest();
  assert.match(k().textContent, /Task about shop/);
  type(q(), 'shops');
  assert.match(k().textContent, /Task about shop/, 'what was found stays until there is something newer');
  key('Enter');
  await rest();
  assert.ok(k(), 'Enter waits for what these words find');
  open.shift()!();
  await rest();
  assert.equal(body.querySelector('dialog.pal'), null, 'and then opens it');
  assert.ok(calls.some((c) => c.path.startsWith('talk?') && c.path.includes('thread=shops')), JSON.stringify(calls.slice(-3)));
  for (const d of [...body.querySelectorAll('dialog')]) d.close();
  for (const w of ['sh', 'sho', 'shop', 'shops']) delete replies[`find?q=${w}`];
  await rest();
});

/* ---- F37: Tab in Ctrl K ---- */
test('F37: Tab changes the mode in the empty question, walks into an answer, and Shift+Tab walks back out', async () => {
  await enter({});
  const k = () => body.querySelector('dialog.pal')!, mode = () => k().querySelector('[aria-pressed=true]')!.textContent, q = () => k().querySelector('input')!;
  key('k', { ctrlKey: true });
  stands(q());
  assert.equal(mode(), 'Find');
  assert.ok(key('Tab').defaultPrevented);
  assert.equal(mode(), 'Ask TensorBank');
  key('Tab', { shiftKey: true });
  assert.equal(mode(), 'Find');
  key('Tab', { shiftKey: true });
  assert.equal(mode(), 'Start a task');
  key('Tab', { shiftKey: true });
  assert.equal(mode(), 'Ask TensorBank');
  stands(q(), 'the keyboard stays in the question all that time');
  replies['bank/ask'] = () => ({ json: { state: 'current', sentence: 'Backups run at 03:00.', project: null, when: null, history: [], others: [], near: [], fact: { id: 'f1', project: 'shop', kind: 'decision', subject: 'Backup time', statement: 'Backups run at 03:00.' } } });
  type(q(), 'When do backups run?');
  key('Enter');
  await rest();
  assert.match(k().textContent, /Backups run at 03:00\./);
  // From the question, Tab after Tab, until it is in the answer. The mode never changes under way.
  let steps = 0;
  while (!focused().closest('.answer') && steps++ < 12) { assert.ok(!key('Tab').defaultPrevented, 'the browser moves the focus itself'); assert.equal(mode(), 'Ask TensorBank'); }
  assert.ok(focused().closest('.answer'), 'it arrived in the answer');
  assert.equal(focused().tagName, 'BUTTON');
  // And back the same way, from the answer's own control.
  for (let i = 0; i < steps; i++) { assert.ok(!key('Tab', { shiftKey: true }).defaultPrevented); assert.equal(mode(), 'Ask TensorBank'); }
  stands(q());
  assert.match(k().textContent, /Backups run at 03:00\./, 'the answer is still there');
  key('Tab', { shiftKey: true });
  assert.notEqual(focused(), q(), 'Shift+Tab in the question leaves it too, as long as there is an answer');
  // A new question takes the answer away, and Tab changes the mode again.
  type(q(), 'What is the price?');
  assert.ok(key('Tab').defaultPrevented);
  assert.equal(mode(), 'Start a task');
  key('Escape');
  await rest();
});

/* ---- G10: every press names the version it is about ---- */
test('G10: an undo sends the version that came back with the press, from the row and from the toast, and nothing is fetched for it', async () => {
  await enter({ ideas: [idea({ id: 'y' })] });
  await enterOn('Queue it', row('y'));
  assert.deepEqual(sentTo('loop/queue'), [{ id: 'y', seen: 'y.v1' }]);
  await enterOn('Take it out', row('y'));
  assert.deepEqual(sentTo('loop/unqueue'), [{ id: 'y', seen: 'y.v2' }]);
  await enterOn('Skip', row('y'));
  await enterOn('Undo', row('y'));
  assert.deepEqual([sentTo('loop/no'), sentTo('loop/back')], [[{ id: 'y', seen: 'y.v3' }], [{ id: 'y', seen: 'y.v4' }]]);
  // On a card the way back is in the toast.
  await enter({ ideas: [idea({ id: 'r', state: 'ready', v: 5 })] });
  await enterOn('No');
  await enterOn('Not for me');
  assert.deepEqual(sentTo('loop/no'), [{ id: 'r', seen: 'r.v5', why: 'Not for me' }]);
  tap(named('Undo', body.querySelector('#toasts')!));
  await rest();
  assert.deepEqual(sentTo('loop/back'), [{ id: 'r', seen: 'r.v6' }]);
  assert.equal(w.ideas[0].state, 'ready');
  assert.deepEqual(asked(), [], 'no version was asked for just to press with it');
});
test('G10: an undo never undoes something newer. It says so, and the next press is about what stands there then', async () => {
  await enter({ ideas: [idea({ id: 'y', title: 'Four fields' })] });
  await enterOn('Queue it', row('y'));
  // On another device it was taken out, and approved again for another project.
  Object.assign(w.ideas[0], { v: 7 });
  await app.load('loop');
  await enterOn('Take it out', row('y'));
  assert.deepEqual(sentTo('loop/unqueue'), [{ id: 'y', seen: 'y.v2' }]);
  assert.equal(w.ideas[0].state, 'queued', 'the newer approval stands');
  assert.match(toasts(), /It has moved on since you looked/);
  await enterOn('Take it out', row('y'));
  assert.deepEqual(sentTo('loop/unqueue').at(-1), { id: 'y', seen: 'y.v7' }, 'now it is about the one on the screen');
  assert.equal(w.ideas[0].state, 'found');
  assert.deepEqual(asked(), []);
});
test('G10: the queue sends the version its row shows, and Test now the order that was on the screen', async () => {
  const q = (id: string, ord: number) => idea({ id, title: `Idea ${id}`, state: 'queued', ord, by: 'You', v: 4 });
  await enter({ ideas: [q('a', 1), q('b', 2), q('c', 3)], queueSeen: 'order-1' }, 'brief');
  // Another page puts them in another order, and changes one. This page still shows what it showed.
  w.queueSeen = 'order-2';
  w.ideas[2].v = 9;
  replies['loop/now'] = (b) => (b.queue === w.queueSeen ? { json: { n: 1, started: [{ id: 'a', title: 'Idea a', sure: true }], held: [], left: 5 } } : { status: 409, json: { error: 'The queue changed since you looked.' } });
  await enterOn('Take out: Idea c');
  assert.deepEqual(sentTo('loop/unqueue'), [{ id: 'c', seen: 'c.v4' }]);
  assert.equal(w.ideas[2].state, 'queued');
  await enter({ ideas: [q('a', 1), q('b', 2)], queueSeen: 'order-1' }, 'brief');
  replies['loop/now'] = (b) => (b.queue === w.queueSeen ? { json: { n: 1, started: [{ id: 'a', title: 'Idea a', sure: true }], held: [], left: 5 } } : { status: 409, json: { error: 'The queue changed since you looked.' } });
  w.queueSeen = 'order-2';
  await enterOn('Test now');
  assert.deepEqual(sentTo('loop/now'), [{ queue: 'order-1' }]);
  assert.match(toasts(), /The queue changed since you looked/);
  await enterOn('Test now');
  assert.deepEqual(sentTo('loop/now').at(-1), { queue: 'order-2' }, 'after the page was drawn again');
});
test('G10: a finding is saved, skipped and taken back by its version, one by one and together', async () => {
  const news = () => [finding(), finding({ n: 1, says: 'Second.' }), finding({ n: 2, says: 'Third.' })];
  await enter({ news: news(), looks: [{ id: 'l1' }] }, 'brief');
  await enterOn('Skip', row('l1#0'));
  assert.deepEqual(sentTo('loop/skip'), [{ id: 'l1', n: 0, seen: 'l1#0.v1' }]);
  await enterOn('Undo', row('l1#0'));
  assert.deepEqual(sentTo('loop/skip').at(-1), { id: 'l1', n: 0, on: false, seen: 'l1#0.v2' });
  // Skipped on another page after this one was drawn: a save here is refused, and nothing is in TensorBank.
  w.news[1].said = 'skip';
  w.news[1].v = 2;
  await enterOn('Save to Shop', row('l1#1'));
  assert.deepEqual(sentTo('loop/remember'), [{ id: 'l1', n: 1, seen: 'l1#1.v1' }]);
  assert.ok(!w.news[1].fact);
  assert.match(toasts(), /It has moved on/);
  await enter({ news: news(), looks: [{ id: 'l1' }] }, 'brief');
  await enterOn('Save the 3 it recommends');
  assert.deepEqual(sentTo('loop/remember').map((b) => b!.seen), ['l1#0.v1', 'l1#1.v1', 'l1#2.v1']);
});
test('G10: moving something names the goal as the window showed it. If that changed since, nothing moves and it says so', async () => {
  await enter({ ideas: [idea({ id: 'y' })], news: [finding()], none: [{ id: 'n1', url: null, who: null, mine: true, source: 'You', text: 'Ten hooks', why: 'No numbers.', look: 'l1', at: Date.now(), ref: null, from: 'You' }], looks: [{ id: 'l1' }] }, 'brief');
  let on = 3;
  replies['loop/place'] = (b) => (b.aim && b.aimRev !== on ? { status: 409, json: { error: 'That goal was changed since you opened this.' } } : { json: { id: 'new', state: 'queued', when: null, seen: 'new.v2' } });
  const move = async (from: El) => { tap(from); await rest(); const b = body.querySelectorAll('dialog button').find((x) => x.dataset.f === 'pltest')!; tap(b); await rest(); };
  on = 4;
  await move(named('Something else', row('y')));
  assert.deepEqual(sentTo('loop/place'), [{ what: 'idea', id: 'y', seen: 'y.v1', go: 'test', aim: 'a1', aimRev: 3 }]);
  assert.equal(body.querySelectorAll('dialog').length, 0, 'the window is closed');
  assert.match(toasts(), /That goal was changed since you opened this/);
  assert.match(row('y').textContent, /Queue it/, 'and it is where it was');
  w.aims[0].rev = 4;
  await app.load('loop');
  await move(named('Something else', row('y')));
  assert.equal(sentTo('loop/place').at(-1)!.aimRev, 4);
  tap(named('Save to TensorBank1'));
  await move(named('Something else', row('l1#0')));
  assert.deepEqual(sentTo('loop/place').at(-1), { what: 'finding', id: 'l1', n: 0, seen: 'l1#0.v1', go: 'test', aim: 'a1', aimRev: 4 });
  // Without a goal there is nothing to name.
  tap(named('Nothing for you1'));
  tap(named('Move it'));
  await rest();
  const s = body.querySelector('dialog select')!;
  s.value = '';
  send(s, 'input');
  send(s, 'change');
  tap(body.querySelectorAll('dialog button').find((x) => x.dataset.f === 'plpost')!);
  await rest();
  assert.deepEqual(sentTo('loop/place').at(-1), { what: 'find', id: 'n1', go: 'post' });
});
test('G10: something worth knowing that was moved to the tests is taken out again by the version the idea has, not by its own old one', async () => {
  await enter({ news: [finding()], looks: [{ id: 'l1' }] }, 'brief');
  // As the server does it: the version that comes back is that of the finding.
  replies['loop/place'] = () => { Object.assign(w.news[0], { idea: 'new', v: 2 }); w.ideas.push(idea({ id: 'new', title: 'It became this', state: 'queued', ord: 1, by: 'You' })); return { json: { id: 'new', state: 'queued', when: null, seen: seen(w.news[0]) } }; };
  tap(named('Something else', row('l1#0')));
  await rest();
  tap(body.querySelectorAll('dialog button').find((x) => x.dataset.f === 'pltest')!);
  await rest();
  tap(named('Take it out', row('l1#0')));
  await rest();
  assert.deepEqual(sentTo('loop/unqueue'), [{ id: 'new', seen: 'new.v1' }]);
  assert.equal(w.ideas[0].state, 'found', 'the first press does it');
});
test('G10: every press on a card carries the version the card shows', async () => {
  const T = { worked: 'yes', summary: 'It works.', before: 74, after: 31, unit: 'seconds', better: 'lower' };
  const cases: [Row, string[], string][] = [
    [{ state: 'ready', trial: T }, ['Keep it'], 'keep'], [{ state: 'ready', trial: T }, ['Not now'], 'later'], [{ state: 'ready', trial: T }, ['No', 'Just no'], 'no'],
    [{ state: 'found' }, ['Queue it'], 'queue'], [{ state: 'found' }, ['Test it now'], 'try'], [{ state: 'found', kind: 'words' }, ['Draft it'], 'queue'], [{ state: 'found', kind: 'habit' }, ['Start my week'], 'keep'],
    [{ state: 'queued' }, ['Test it now'], 'try'], [{ state: 'queued' }, ['Take it out'], 'unqueue'], [{ state: 'building' }, ['It is out'], 'shipped'], [{ state: 'building' }, ['Stop it', 'Not needed any more'], 'stop'],
    [{ state: 'shipped', shipped_at: 1, asks: 2 }, ['Yes'], 'end'], [{ state: 'later' }, ['Bring it back'], 'back'], [{ state: 'no', trial: { ...T, worked: 'no' } }, ['Try it again'], 'again'],
  ];
  for (const [o, presses, verb] of cases) {
    await enter({ ideas: [idea({ id: 'c', v: 3, ...o })] }, 'c');
    for (const p of presses) await enterOn(p, page().querySelector('.idea')!);
    const did = calls.filter((c) => c.path.startsWith('loop/'));
    assert.deepEqual(did.map((c) => [c.path, c.body!.id, c.body!.seen]), [[`loop/${verb}`, 'c', 'c.v3']], `${presses.join(', ')} of one that is ${o.state}`);
  }
  // And nowhere in these screens is a version asked for to press with it.
  for (const f of ['brief.js', 'loop.js', 'hear.js']) assert.doesNotMatch(readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8'), /seenNow|seen: await/);
});
test('G10 and G12: trying again is one call. If something settled stands against it, the brief opens and says which', async () => {
  const failed = idea({ id: 'n', title: 'Cache the prices', state: 'no', trial: { worked: 'no', summary: 'Slower.', before: 53, after: 84, unit: 'seconds', better: 'lower' } });
  await enter({ ideas: [failed] }, 'n');
  await enterOn('Try it again');
  assert.deepEqual(calls.filter((c) => c.path.startsWith('loop/')), [{ path: 'loop/again', body: { id: 'n', seen: 'n.v1' } }]);
  assert.match(toasts(), /An agent is testing it in its own copy/);
  await enter({ ideas: [idea({ ...failed, state: 'no', v: 1 })] }, 'n');
  replies['loop/again'] = () => { Object.assign(w.ideas[0], { state: 'found', v: 2, before: { id: 'f1', text: 'Never cache a price.', against: true, more: ['Prices are read live.'] } }); return { json: { state: 'found', why: 'Never cache a price.', seen: 'n.v2' } }; };
  await enterOn('Try it again');
  assert.match(toasts(), /It waits in the brief\. You settled something about this: Never cache a price\./);
  assert.doesNotMatch(toasts(), /testing it/);
  assert.ok(page().querySelector('.brief'), 'the brief is open');
  assert.match(row('n').textContent, /This goes against something you settled: Never cache a price\.And: Prices are read live\./);
  // No place today: it is in the queue, and that is what it says. Nothing about the brief.
  await enter({ ideas: [idea({ ...failed, state: 'no', v: 1 })] }, 'n');
  replies['loop/again'] = () => { Object.assign(w.ideas[0], { state: 'queued', ord: 1, v: 2 }); return { json: { state: 'queued', why: 'Today’s helpers are used up.', seen: 'n.v2' } }; };
  await enterOn('Try it again');
  assert.equal(toasts(), 'In the queue. Not now: Today’s helpers are used up.');
});

/* ---- G21: words that are true ---- */
test('G21: what a press says follows what came of it: begun, tonight, or waiting and for what', async () => {
  const say = async (o: Row, press: string, more: Row = {}) => { await enter({ ideas: [idea({ id: 'c', ...o })], ...more }, 'c'); await enterOn(press, page().querySelector('.idea')!); return toasts(); };
  const draft = { kind: 'words', format: 'post' };
  assert.equal(await say(draft, 'Draft it', { when: 'tonight', on: true }), 'In the queue. It is written tonight at 2:00.');
  assert.doesNotMatch(text(), /An agent is writing it|Being written/, 'nor does the card, or the queue');
  assert.equal(await say(draft, 'Draft it', { blocked: 'Today’s helpers are used up.' }), 'In the queue. Not now: Today’s helpers are used up.');
  assert.equal(await say(draft, 'Draft it'), 'In the queue. Every night is off, so press Test now there when you like.');
  assert.equal(await say({}, 'Queue it', { when: 'tonight', on: true }), 'In the queue. It is tested tonight at 2:00.');
  assert.equal(await say({}, 'Queue it', { on: true }), 'In the queue. It says there what it waits for.');
  assert.equal(await say({}, 'Test it now'), 'An agent is testing it in its own copy.');
  await enter({ ideas: [idea({ id: 'c', ...draft })] }, 'c');
  replies['loop/queue'] = () => { w.ideas[0].state = 'trying'; w.ideas[0].v++; return { json: { state: 'trying', when: null, seen: 'c.v2' } }; };
  await enterOn('Draft it', page().querySelector('.idea')!);
  assert.equal(toasts(), 'An agent is writing it from your real work.');
  // In the brief the same press says the same.
  await enter({ ideas: [idea({ id: 'c', ...draft })], when: 'tonight', on: true });
  await enterOn('Draft it', row('c'));
  assert.equal(toasts(), 'In the queue. It is written tonight at 2:00.');
});
test('G21: each one in the queue says what holds it. What the owner settled can be looked at and approved right there', async () => {
  const q = (id: string, ord: number, o: Row = {}) => idea({ id, title: `Idea ${id}`, state: 'queued', ord, by: 'You', ...o });
  const why = 'You settled this after you approved it: Never mail without my OK.';
  await enter({ ideas: [q('a', 1, { holds: why, before: { id: 'f1', text: 'Never mail without my OK.', against: true } }), q('b', 2), q('c', 3), q('d', 4), q('e', 5, { holds: 'Its goal rests.' })] }, 'brief');
  const queue = page().querySelector('.queue')!, li = (id: string) => row(`q:${id}`).textContent;
  assert.match(li('a'), /You settled this after you approved it: Never mail without my OK\.Approve it anywayLook at it/);
  assert.match(li('b'), /Next, in Shop, you approved it/);
  assert.match(li('d'), /Waits its turn/);
  assert.match(li('e'), /Its goal rests\./);
  assert.doesNotMatch(li('b') + li('c') + li('d'), /Approve it anyway/, 'nothing holds these');
  assert.match(queue.textContent, /Every night is off, so press Test now when you like/);
  assert.equal(named('Test now').title, 'Starts: Idea b, and Idea c');
  await enterOn('Approve it anyway', row('q:a'));
  assert.deepEqual(sentTo('loop/queue'), [{ id: 'a', seen: 'a.v1' }]);
  assert.match(li('a'), /Next/);
  // Nothing else to do, and still not "nothing to decide": it is the one thing that needs the owner.
  await enter({ ideas: [q('a', 1, { holds: why, asked: true, before: { id: 'f1', text: 'Never mail without my OK.', against: true } })], blocked: why });
  assert.match(page().textContent!, /One thing needs you\./);
  assert.match(page().querySelector('.idea')!.textContent, /Approve it anyway/);
  // The card of such a one offers the same.
  await enter({ ideas: [q('a', 1, { holds: why, before: { id: 'f1', text: 'Never mail without my OK.', against: true } })], blocked: why }, 'brief');
  assert.equal(named('Test now').disabled, true);
  assert.equal(named('Test now').title, why);
  assert.match(page().querySelector('.queue')!.textContent, /Test now is off\. It waits for your word\..*You settled this after you approved it/, 'said once, in its own row');
  await enterOn('Look at it', row('q:a'));
  const card = () => page().querySelector('.idea')!.textContent;
  assert.equal(card().split('Never mail without my OK.').length, 2, `said once: ${card().slice(0, 200)}`);
  await enterOn('Approve it anyway', page().querySelector('.idea')!);
  assert.deepEqual(sentTo('loop/queue'), [{ id: 'a', seen: 'a.v1' }]);
  // Five results wait: that holds all of them, is said once, and no yes to one of them lifts it.
  const full = '5 results wait for your yes or no, or are on the way. Those first.';
  await enter({ ideas: [...[1, 2, 3, 4, 5].map((n) => idea({ id: `r${n}`, state: 'ready' })), q('a', 1, { holds: full })], blocked: full }, 'brief');
  assert.match(page().querySelector('.queue')!.textContent, /Test now is off\. 5 results wait for your yes or no/);
  assert.doesNotMatch(li('a'), /Approve it anyway|results wait/);
});
test('G21: the receipt of Test now tells begun, asked for and held apart, each by what it is called now', async () => {
  const q = (id: string, ord: number) => idea({ id, title: `Idea ${id}`, state: 'queued', ord, by: 'You' });
  await enter({ ideas: [q('a', 1), q('b', 2), q('c', 3)], blocked: null }, 'brief');
  replies['loop/now'] = () => { for (const i of w.ideas.slice(0, 2)) i.state = 'trying'; w.ideas[1].stuck = 'T3 Code did not say whether it began. It looks again.'; w.ideas[2].holds = 'Its goal rests.'; return { json: { n: 2, started: [{ id: 'a', title: 'old words', sure: true }, { id: 'b', title: 'old words', sure: false }], held: [{ id: 'c', title: 'old words', why: 'Its goal rests.' }], left: 3 } }; };
  await enterOn('Test now');
  const said = page().querySelector('.receipt')!.textContent;
  assert.match(said, /One was started: Idea a/);
  assert.match(said, /One was asked for, not confirmed yet: Idea b/);
  assert.match(said, /One was not started: Idea c \(Its goal rests\.\)/);
  assert.match(said, /3 helpers left today/);
  assert.doesNotMatch(said, /old words/);
  assert.ok(focused().className.includes('receipt'), 'Test now went off, so the keyboard is on what came of it');
  assert.match(row('q:b').textContent, /T3 Code did not say whether it began/);
  // Nothing began, and it says why and what became of each.
  await enter({ ideas: [q('a', 1)] }, 'brief');
  replies['loop/now'] = () => ({ json: { n: 0, started: [], held: [{ id: 'a', title: 'x', why: 'T3 Code refused it.' }], left: 5 } });
  await enterOn('Test now');
  assert.equal(page().querySelector('.receipt p')!.textContent, 'One was not started: Idea a (T3 Code refused it.)');
});
test('G21: the press on My five minutes says what came of it, and opens the brief if something was not done', async () => {
  const both = () => [idea({ id: 'a', title: 'First' }), idea({ id: 'b', title: 'Second', created_at: 5 })];
  const five = async (o: Row) => { await enter(o); app.go('five'); app.S.data.five = { questions: [], left: 0, days: [], week: [], made: [], pieces: [], numbers: [], lessons: [], goals: [] }; const brief = await load('brief.js'), box = new El('div'); body.append(box); const draw = () => { const t = brief.teaser(ctx, () => loop.show(ctx, 'brief')); box.replaceChildren(...(t ? [t] : [])); }; draw(); return box; };
  let box = await five({ ideas: both(), when: 'tonight', on: true });
  await enterOn('Queue the 2 it recommends', box);
  assert.equal(toasts(), 'In the queue. It is tested tonight at 2:00.');
  box.remove();
  box = await five({ ideas: both() });
  w.ideas[1].v = 9;
  await enterOn('Queue the 2 it recommends', box);
  assert.equal(app.S.view, 'loop');
  assert.match(page().querySelector('.receipt')!.textContent, /One queued: First.*One was not: Second/);
  box.remove();
});
test('G21: a wish from Hear and an issue say whether an agent is on it or whether they wait in the brief', async () => {
  const hear = await load('hear.js'), wish = { id: 'h1', kind: 'request', status: 'new', text: 'Dark mode please', topic: 'dark mode', others: [], handle: 'example_mika', platform: 'x', at: Date.now() };
  const press = async (r: Row) => {
    await enter({ ideas: [idea({ id: 'w1', title: 'Dark mode', state: r.state })] });
    app.S.data.hear = { heard: [wish], hidden: 0, projects: [{ machine: 'm1', id: 'p1', title: 'Shop' }], visits: [] };
    replies['loop/heard'] = () => ({ json: { id: 'w1', seen: 'w1.v2', ...r } });
    const box = new El('div');
    body.append(box);
    box.append(...hear.panel(ctx).flat(9).filter((x: unknown) => x instanceof El));
    tap(named('Test it first', box));
    await rest();
    tap(named('Test it now', body.querySelector('dialog')!));
    await rest();
    box.remove();
    return toasts();
  };
  assert.equal(await press({ state: 'trying' }), 'An agent is testing it in its own copy.');
  assert.ok(page().querySelector('.idea'), 'and its card is open');
  assert.equal(await press({ state: 'found', why: 'We stay light.' }), 'It waits in the brief. You settled something about this: We stay light.');
  assert.ok(page().querySelector('.brief'), 'the brief is open');
});

/* ---- G12, G22 and G24: what is shown ---- */
test('G12: every earlier test stays on the card, one line each', async () => {
  await enter({ ideas: [idea({ id: 'c', state: 'ready', trial: { worked: 'yes', summary: 'Now it is.', before: 73, after: 41, unit: 'seconds', better: 'lower' }, tries: [{ at: Date.now() - 9 * 86_400_000, worked: 'unclear', before: null, after: null, unit: '', summary: 'The test did not run. It needs a key.' }, { at: Date.now() - 3 * 86_400_000, worked: 'no', before: 53, after: 84, unit: 'seconds', summary: 'Slower.' }] })] }, 'c');
  const lines = page().querySelector('.tries')!.querySelectorAll('small').map((x) => x.textContent);
  assert.deepEqual(lines, ['Tested 3 days ago: it did not help. From 53 to 84 seconds', 'Tested 9 days ago: not clear whether it helped. The test did not run.']);
});
test('G22: a second agent counted only if there are numbers, and both counts are shown when there are two', async () => {
  const card = async (again: Row, o: Row = {}) => { await enter({ ideas: [idea({ id: 'c', state: 'building', trial: { worked: 'yes', summary: 'It works.', before: 74, after: 31, unit: 'seconds', better: 'lower' }, again, ...o })] }, 'c'); return page().querySelector('.idea')!.textContent; };
  assert.match(await card({ said: 'held', counted: true, before: 81, after: 42 }), /A second agent counted too: it holds upFrom 81 to 42\. The first agent: from 74 to 31/);
  assert.match(await card({ said: 'held', counted: false, before: null, after: null }), /A second agent says it holds up, without a number/);
  assert.match(await card({ said: 'not', counted: true, before: 81, after: 90 }), /A second agent counted too: it does not hold up/);
  const only = await card({ said: 'not', counted: false, before: null, after: null });
  assert.match(only, /A second agent says it does not hold up, without a number/);
  assert.doesNotMatch(only, /counted too|Counted again/);
  assert.match(await card({ said: 'not', counted: false }, { state: 'no' }), /^It did not hold up/);
  assert.match(await card({ said: 'not', counted: true, before: 81, after: 90 }, { state: 'no' }), /^Counted again\. It did not hold up/);
  assert.match(page().querySelector('.ended')!.textContent, /Counted again, and it did not hold up/);
});
test('G24: everything under Not now can be reached and answered, not only the first thirty', async () => {
  await enter({ old: Array.from({ length: 36 }, (_, n) => finding({ n, says: `Item ${n}.` })) }, 'brief');
  replies['loop?older=30'] = () => ({ json: structuredClone(list()) });
  const saves = () => buttons(page()).filter((b) => b.textContent === 'Save to Shop').length;
  assert.equal(saves(), 30);
  await enterOn('Show all 36');
  assert.equal(saves(), 36);
  await enterOn('Skip', row('l1#35'));
  assert.deepEqual(sentTo('loop/skip'), [{ id: 'l1', n: 35, seen: 'l1#35.v1' }]);
  assert.equal(saves(), 35);
});
test('one that is stuck says so, on its card, in the queue and in the list, and claims no agent', async () => {
  await enter({ ideas: [idea({ id: 'c', state: 'trying', stuck: 'T3 Code did not say whether it began. It looks again.' })] }, 'c');
  const said = page().querySelector('.idea')!.textContent;
  assert.match(said, /^Something is in the way/);
  assert.match(said, /T3 Code did not say whether it began/);
  assert.doesNotMatch(said, /Being tested now|An agent builds/);
  loop.show(ctx, 'side:1');
  assert.match(page().querySelector('.sidelist')!.textContent, /Something is in the way/);
});
test('F27 and G20: a Forget between a press and its answer leaves no words behind, also not in what the owner is told', async () => {
  await enter({ ideas: [idea({ id: 'n', title: 'Harrowgate', state: 'no', trial: { worked: 'no', summary: 'Slower.' } })] }, 'n');
  replies['loop/again'] = () => { w.ideas = []; w.forgets = 1; return { json: { state: 'found', why: 'Harrowgate pays late.', seen: 'n.v2' } }; };
  await enterOn('Try it again');
  assert.equal(toasts(), 'It waits in the brief. You settled something about this.');
  assert.doesNotMatch(body.textContent, /Harrowgate/);
});

/* ---- what the last outside check found on the screens ---- */
const YES = 'T3 Code has not said yet whether it began. This card tells you when it has.', AGENT = /An agent is (?:testing|writing|building)|An agent counts again|An agent builds the smallest/;
test('H25: a press on one idea that T3 Code did not confirm says that, whatever was pressed, and claims no agent', async () => {
  const unsure = (state: string) => (b: Row) => { const i = [...w.ideas, ...w.ended].find((x: Row) => x.id === b.id); Object.assign(i, { state, stuck: YES.split('.')[0] + '.', v: i.v + 1 }); return { json: { state, sure: false, seen: seen(i) } }; };
  const ways: [string, Row, string][] = [['Test it now', { state: 'found' }, 'try'], ['Test it now', { state: 'queued', ord: 1 }, 'try'], ['Draft it', { state: 'found', kind: 'words', format: 'post' }, 'queue'], ['Try it again', { state: 'no', trial: { worked: 'no', summary: 'Slower.' } }, 'again'], ['Keep it', { state: 'ready', trial: { worked: 'yes', summary: 'Faster.' } }, 'keep']];
  for (const [name, o, verb] of ways) {
    await enter({ ideas: [idea({ id: 'n', title: 'Four fields', ...o }), idea({ id: 'other', title: 'Another result', state: 'ready', trial: { worked: 'yes', summary: 'x' } })] }, 'n');
    replies[`loop/${verb}`] = unsure(verb === 'keep' ? 'building' : 'trying');
    await enterOn(name);
    assert.equal(toasts(), YES, name);
    const card = page().querySelector('.idea')!.textContent;
    assert.match(card, /Something is in the way.*Four fields/, `${name}: it stays on the card that says so`);
    assert.match(card, /has not said yet whether it began/);
    assert.doesNotMatch(card, AGENT, name);
  }
  // The same from the row in the brief, and from the window that asks for a place.
  await enter({ ideas: [idea({ id: 'p', title: 'A post', kind: 'words', format: 'post' })] }, 'brief');
  replies['loop/queue'] = unsure('trying');
  await enterOn('Draft it', row('p'));
  assert.equal(toasts(), YES);
  assert.match(row('p').textContent, /has not said yet whether it began/);
  assert.doesNotMatch(page().textContent, /Being written|An agent is on it, in its own copy/);
  await enter({ ideas: [idea({ id: 'n', place: null })] }, 'n');
  replies['loop/try'] = unsure('trying');
  await enterOn('Test it now');
  await enterOn('Test it now', body.querySelector('dialog')!);
  assert.equal(toasts(), YES);
  // Confirmed, it says what is so.
  await enter({ ideas: [idea({ id: 'n' })] }, 'n');
  await enterOn('Test it now');
  assert.equal(toasts(), 'An agent is testing it in its own copy.');
});
test('H10: every settled text a yes covers can be read before the button, on the card, in the brief and in the queue', async () => {
  const more = ['Second rule.', 'Third rule.', 'Fourth rule.', 'Fifth rule.'], before = { id: 'f1', text: 'First rule.', against: true, more }, why = 'You settled this after you approved it: First rule.';
  const check = (root: El, button: string, open: number) => {
    const near = root.querySelector('.near')!, rest = near.querySelector('details')!, all = root.textContent;
    for (const x of ['First rule.', ...more]) assert.equal(all.split(x).length, 2, `${x} once: ${all}`);
    assert.equal(rest.querySelector('summary')!.textContent, `Show ${open} more`);
    assert.ok(!/First|Second|Third/.test(rest.textContent) && /Fourth rule\..*Fifth rule\./.test(rest.textContent), 'three stand there, the rest is one press away');
    assert.ok(all.indexOf('Fifth rule.') < all.indexOf(button), `before ${button}`);
  };
  await enter({ ideas: [idea({ id: 'a', state: 'found', before }), idea({ id: 'b', state: 'queued', ord: 1, by: 'You', holds: why, asked: true, before })], blocked: why }, 'brief');
  check(row('a'), 'Queue it', 2);
  check(row('q:b'), 'Approve it anyway', 2);
  loop.show(ctx, 'b');
  check(page().querySelector('.idea')!, 'Approve it anyway', 2);
  // With three or fewer nothing is folded away, and one that is said already is not said twice.
  await enter({ ideas: [idea({ id: 'a', state: 'found', before: { ...before, more: more.slice(0, 2) } }), idea({ id: 'b', state: 'queued', ord: 1, by: 'You', holds: why, asked: true, before: { ...before, more: [] } })], blocked: why }, 'brief');
  assert.equal(row('a').querySelector('.near')!.querySelector('details'), null);
  assert.match(row('a').textContent, /First rule\.And: Second rule\.And: Third rule\./);
  assert.equal(row('q:b').querySelector('.near'), null);
});
test('H27: what was left out, and links without words, can all be reached, also when the server sends only a part at first', async () => {
  const none = Array.from({ length: 130 }, (_, n) => ({ id: `n${n}`, url: null, who: 'example_max', from: '@example_max', mine: false, source: 'x', text: `Left out ${n}.`, why: 'No numbers.', look: 'l1', at: NOW - n })), finds = Array.from({ length: 1700 }, (_, n) => ({ id: `f${n}`, aim: null, source: 'x', url: `https://x.com/i/status/${n}`, who: null, mine: true, text: '', by: 'You', at: NOW - n, ref: null, reads: 0 }));
  const part = (path: string) => { const q = new URLSearchParams(path.slice(5)), f = Number(q.get('finds') ?? 300), n = Number(q.get('none') ?? 100); return { ...structuredClone(list()), finds: finds.slice(0, f), findsTotal: finds.length, none: none.slice(0, n), noneTotal: none.length }; };
  await enter({}, 'brief');
  partly = part;
  await app.load('loop');
  await rest();
  assert.match(page().querySelector('.cats')!.textContent, /Nothing for you130/, 'the number is all of them');
  await enterOn('Nothing for you130');
  const left = () => page().querySelector('.takes')!.querySelectorAll('li').length;
  assert.equal(left(), 12);
  await enterOn('Show all 130');
  assert.equal(left(), 130);
  assert.match(page().textContent, /Left out 129\./);
  const links = () => page().querySelector('.dropin')!.querySelectorAll('li').length;
  assert.equal(links(), 8);
  await enterOn('Show all 1700');
  assert.equal(links(), 1000, 'a good part at a time');
  await enterOn('Show more. 700 older ones');
  assert.equal(links(), 1500);
  await enterOn('Show more. 200 older ones');
  assert.equal(links(), 1700);
  assert.ok(!buttons(page()).some((b) => /^Show (?:all|more)/.test(b.textContent)));
  assert.ok(calls.some((c) => c.path === 'loop?older=30&finds=1700&none=130'), calls.map((c) => c.path).at(-1));
  // Leaving the page gives the first part back.
  loop.leave();
  assert.equal(loop.query(), 'older=30');
});
test('H28: a result whose place in T3 Code is another project now is tested again somewhere else, and never kept there', async () => {
  const r = (o: Row = {}) => idea({ id: 'n', title: 'Four fields', state: 'ready', elsewhere: true, trial: { worked: 'yes', summary: 'Faster.', before: 74, after: 31, unit: 'seconds', better: 'lower' }, ...o }), card = () => page().querySelector('.idea')!;
  await enter({ ideas: [r()] }, 'n');
  assert.match(card().textContent, /T3 Code has another project in that place now\./);
  assert.ok(!buttons(card()).some((b) => /^(?:Keep it|Keep it, but)$/.test(b.textContent)), 'it cannot be kept there, so that is not offered');
  assert.doesNotMatch(card().textContent, /Keep it, and a second agent/);
  loop.show(ctx, 'side:1');
  assert.match(page().querySelector('.sidelist')!.textContent, /Its place is another project now/);
  loop.show(ctx, 'n');
  replies['loop/again'] = (b) => { Object.assign(w.ideas[0], { state: 'trying', elsewhere: false, v: 2 }); return { json: { id: b.id, state: 'trying', sure: true, seen: 'n.v2' } }; };
  await enterOn('Test it again in...');
  const dialog = body.querySelector('dialog')!;
  assert.match(dialog.textContent, /What was counted before stays on the card\./);
  await enterOn('Test it now', dialog);
  assert.deepEqual(sentTo('loop/again'), [{ id: 'n', seen: 'n.v1', machine: 'm1', t3Project: 'p1' }]);
  assert.equal(toasts(), 'An agent is testing it in its own copy.');
  // Something settled stands against it there: it waits in the brief, and nothing began.
  await enter({ ideas: [r()] }, 'n');
  replies['loop/again'] = () => { Object.assign(w.ideas[0], { state: 'found', elsewhere: false, v: 2 }); return { json: { id: 'n', state: 'found', why: 'Never touch the form.', seen: 'n.v2' } }; };
  await enterOn('Test it again in...');
  await enterOn('Test it now', body.querySelector('dialog')!);
  assert.match(toasts(), /^It waits in the brief\. You settled something about this: Never touch the form\./);
  assert.ok(page().querySelector('.brief'));
});
test('G26: Undo in a message brings the card back and the keyboard to it', async () => {
  await enter({ ideas: [idea({ id: 'a', title: 'First', state: 'ready' }), idea({ id: 'b', title: 'Second', state: 'ready' })] }, 'b');
  await enterOn('Not now');
  assert.match(page().querySelector('.idea')!.textContent, /First/);
  await enterOn('Undo', body.querySelector('#toasts')!);
  assert.match(page().querySelector('.idea')!.textContent, /Second/, 'the one that was taken back, not the next that waits');
  assert.equal(focused().dataset.row, 'card:b');
});
test('H25 and H3: a yes that T3 Code did not answer stays on its card, asks nothing else meanwhile, and is no result that waits for the owner', async () => {
  const lost = 'T3 Code did not say whether the build began. It looks again every minute.';
  await enter({ ideas: [idea({ id: 'n', title: 'Four fields', state: 'ready', trial: { worked: 'yes', summary: 'Faster.' } }), idea({ id: 'o', title: 'Another result', state: 'ready', trial: { worked: 'yes', summary: 'x' } })] });
  replies['loop/keep'] = () => { Object.assign(w.ideas[0], { stuck: lost, v: 2 }); return { status: 503, json: { error: 'T3 Code did not say whether it began.' } }; };
  await enterOn('Keep it');
  const card = page().querySelector('.idea')!;
  assert.match(card.textContent, /^Something is in the way.*Four fields.*It looks again every minute\./, 'it does not move on to another card');
  assert.deepEqual(buttons(card).map((b) => b.textContent).filter(Boolean), ['Keep it'], 'nothing that would contradict a task that may be there');
  assert.match(page().textContent, /One result came back\..*1 to decide/, 'the other one');
  delete replies['loop/keep'];
  await enterOn('Keep it', card);
  assert.deepEqual(sentTo('loop/keep').map((b) => b!.seen), ['n.v1', 'n.v2']);
  await enter({ ideas: [idea({ id: 'n', title: 'Four fields', state: 'ready', stuck: lost, trial: { worked: 'yes', summary: 'Faster.' } })] });
  assert.doesNotMatch(page().textContent, /\d to decide|came back|Yes or no/);
  assert.match(page().querySelector('.idea')!.textContent, /Something is in the way.*Four fields/, 'with nothing else to do it is what stands there');
});
test('H4: a test in a place where T3 Code has another project now names that project before the press, in the brief and on the card', async () => {
  const i = idea({ id: 'n', title: 'Four fields', elsewhere: true, shelf: { name: 'Garden', paused: false } });
  await enter({ ideas: [i, idea({ id: 'q', title: 'Queued', state: 'queued', ord: 1, by: 'You', elsewhere: true, shelf: { name: 'Garden', paused: false }, holds: 'T3 Code has another project in that place now, so it asks you first.', asked: true })] }, 'brief');
  const before = (root: El, button: string) => { const s = root.textContent, at = s.indexOf('It would be tested in Garden.'); assert.ok(at >= 0 && at < s.indexOf(button), s); };
  before(row('n'), 'Queue it');
  loop.show(ctx, 'n');
  before(page().querySelector('.idea')!, 'Queue it');
  loop.show(ctx, 'q');
  before(page().querySelector('.idea')!, 'Approve it anyway');
  assert.equal(page().querySelector('.idea')!.textContent.split('another project in that place').length, 2, 'said once');
});
test('a message goes with the next press, because it may not be so any more. What went wrong and a way back stay', async () => {
  await enter({ ideas: [idea({ id: 'a' }), idea({ id: 'b', title: 'Second' })] }, 'brief');
  await enterOn('Queue it', row('a'));
  assert.match(toasts(), /^In the queue\./);
  await enterOn('Take it out', row('a'));
  assert.equal(toasts(), '', 'it is not in the queue any more');
  replies['loop/no'] = () => ({ status: 409, json: { error: OLD } });
  await enterOn('Skip', row('a'));
  delete replies['loop/no'];
  await enterOn('Queue it', row('b'));
  assert.match(toasts(), new RegExp(`^${OLD}In the queue`));
  await enter({ ideas: [idea({ id: 'r', state: 'ready' }), idea({ id: 's', state: 'ready' })] });
  await enterOn('Not now');
  await enterOn('Keep it');
  assert.match(toasts(), /It waits in the list below\.Undo/);
});
test('G26: a card that has nothing left to press keeps the keyboard', async () => {
  await enter({ ideas: [idea({ id: 'n', state: 'no', trial: { worked: 'no', summary: 'Slower.' } })] }, 'n');
  await enterOn('Try it again');
  assert.equal(focused().dataset.row, 'card:n');
});
test('something stopped is not called a no, and an earlier test without a day claims none', async () => {
  await enter({ ideas: [], ended: [idea({ id: 'n', title: 'Four fields', state: 'no', said: 'Not needed any more', trial: { worked: 'yes', summary: 'x', stopped: NOW }, tries: [{ at: null, worked: 'no', before: 4, after: 4.5, unit: 'seconds', summary: '' }] }), idea({ id: 'm', title: 'Said no', state: 'no', said: 'Too big' })] }, 'n');
  assert.match(page().querySelector('.ended')!.textContent, /You stopped it: Not needed any more.*You said no: Too big/);
  assert.match(page().querySelector('.idea')!.textContent, /^You stopped it.*Tested before: it did not help\. From 4 to 4\.5 seconds/);
});
