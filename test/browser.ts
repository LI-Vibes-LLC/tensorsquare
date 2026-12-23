// A small stand-in for a browser, for the tests of the screens: elements, selectors, events that travel, focus, Tab, Enter and dialogs.
// No test in here. The same one stands at the top of screens-c.test.ts.
type Ev = { type: string; target: El; currentTarget: unknown; defaultPrevented: boolean; stopped: boolean; dead: boolean; preventDefault(): void; stopPropagation(): void; stopImmediatePropagation(): void; [k: string]: unknown };
type Fn = (e: Ev) => unknown;
const g = globalThis as Record<string, any>;
export const heard: { type: string; fn: Fn; capture: boolean }[] = [];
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
g.location = { hostname: 'localhost', origin: 'http://localhost', hash: '#site', pathname: '/', search: '' };
g.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} };
g.EventSource = class { close() {} };
g.document = { createElement: (n: string) => new El(n), createElementNS: (_: string, n: string) => new El(n), documentElement: html, body, hidden: false, querySelector: (q: string) => body.querySelector(q), querySelectorAll: (q: string) => body.querySelectorAll(q), addEventListener() {} };
Object.defineProperty(g.document, 'activeElement', { get: focused });
for (const [tag, id] of [['meta', ''], ['canvas', 'scene'], ['div', 'app'], ['div', 'layer'], ['div', 'toasts']] as const) { const e = new El(tag); e.id = id; if (tag === 'meta') e.attrs.name = 'theme-color'; body.append(e); }

export { El, body, focused, g, key, later, send, spots, tap, type };
