// Small helpers for every screen. `h` builds elements; text is always text, never markup.
export const $ = (s, r = document) => r.querySelector(s);
const SVG = 'http://www.w3.org/2000/svg';
// What was typed. A redraw, a reload or a phone that drops the page never loses it; it goes when it was sent, or when the tab is closed.
// A browser may refuse to keep anything at all (private windows, blocked cookies), and what lies there may be from something else. Then this page begins with nothing, and it works.
const kept = new Map((() => { try { const l = JSON.parse(sessionStorage.getItem('typed') ?? '[]'); return Array.isArray(l) ? l.filter((x) => Array.isArray(x) && x.length === 2 && typeof x[0] === 'string') : []; } catch { return []; } })()), opened = new Map();
let warned = false;
// At every key, not a moment later: a phone can drop the page at any time.
const store = () => {
  try { sessionStorage.setItem('typed', JSON.stringify([...kept].filter(([k]) => k !== 'code'))); } catch {
    if (!warned && kept.size) toast('This browser is not keeping what you type. A reload loses it, so copy anything long before you leave this page.', true);
    warned = true;
  }
};
export const forgetAll = () => { kept.clear(); store(); };

export function h(tag, props, ...kids) {
  const [name, ...cls] = tag.split('.'), el = document.createElement(name || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = `${el.className} ${v}`.trim();
    else if (k === 'vars') for (const [n, x] of Object.entries(v)) el.style.setProperty(n, x);
    else if (k === 'keep') {
      el.dataset.keep = v;
      el.addEventListener('input', () => { kept.set(v, el.type === 'checkbox' ? el.checked : el.value); store(); });
    } else if (k in el && k !== 'list' && k !== 'form' && typeof v !== 'object') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  // Last, over whatever value the page came with: what was typed always wins.
  if (props?.keep && name !== 'select' && kept.has(props.keep)) el.type === 'checkbox' ? (el.checked = kept.get(props.keep)) : (el.value = kept.get(props.keep));
  add(el, kids);
  // A panel the owner opened or closed stays that way when the page is drawn again.
  if (name === 'details' && props?.['data-f']) {
    const k = props['data-f'];
    if (opened.has(k)) el.open = opened.get(k);
    el.addEventListener('click', (e) => { if (e.target.closest('summary')?.parentNode === el) opened.set(k, !el.open); });
  }
  // A select takes its value after its options exist.
  if (name === 'select' && (props?.value !== undefined || kept.has(props?.keep))) el.value = kept.has(props.keep) ? kept.get(props.keep) : props.value;
  return el;
}
function add(el, kids) {
  for (const k of kids.flat(Infinity)) if (k !== null && k !== undefined && k !== false && k !== '') el.append(k instanceof Node ? k : String(k));
}
export const forget = (...keys) => { keys.forEach((k) => kept.delete(k)); store(); };
export const typed = (k, fallback = '') => (kept.has(k) ? kept.get(k) : fallback);
export const setTyped = (k, v) => { kept.set(k, v); store(); };
/* A press that waits for an answer sends what stood there when it was pressed. So the boxes are read once, before the first `await`, and never after it. */
/** What was typed in some boxes when a press went out. `forget()`, once it was accepted, empties them and gives back true. If somebody typed on meanwhile, all of them stay, so that the form is still whole for a press of its own.
 * `each`: the boxes change something that is there already. Then those that nobody touched since are as they were saved, and only the others stay. */
export const snap = (keys, each = false) => {
  const now = () => keys.map((k) => JSON.stringify(typed(k, null))), was = now();
  return { forget: () => { const is = now(), same = keys.filter((_, i) => is[i] === was[i]), all = same.length === keys.length; if (all || each) forget(...same); return all; } };
};
/** Other words are about to come into boxes that hold something nobody sent. That is put aside under `name`, as it is, and `aside` offers it in the same form. */
export const setAside = (name, keys) => {
  setTyped(`aside:${name}`, [...typed(`aside:${name}`, []), Object.fromEntries(keys.filter((k) => kept.has(k)).map((k) => [k, typed(k)]))]);
  forget(...keys);
};
const words = (of, keys) => keys.map((k) => String(of(k) ?? '').replace(/\s+/g, ' ').trim()).find(Boolean) ?? '';
/** `says`: the boxes whose words name it. `draw`: draws the form again. What stands there now is put aside in its turn, so nothing is lost either way. */
export const aside = (name, keys, says, draw) => {
  const at = `aside:${name}`, l = typed(at, []), last = l.at(-1), rest = () => (l.length > 1 ? setTyped(at, l.slice(0, -1)) : forget(at)), t = words((k) => last?.[k], says);
  return last && h('div.note', null, h('span.grow', null, `You had typed something else here and did not send it: “${t.length > 90 ? `${t.slice(0, 90)}…` : t}”`),
    btn('Put it back', () => { rest(); if (words(typed, says)) setAside(name, keys); else forget(...keys); for (const [k, v] of Object.entries(last)) setTyped(k, v); draw(); }, { f: 'asideback' }), btn('Throw it away', () => { rest(); draw(); }, { quiet: true, f: 'asidegone' }));
};
/** After a press was accepted: closes the window, unless the owner typed on meanwhile. Then it stays open with what they typed. */
export const sent = (was, close) => (was.forget() ? close?.() : toast('Sent. What you typed since then is still here.'));
/** Everything typed whose name begins like this. */
export const typedLike = (prefix) => [...kept.keys()].filter((k) => k.startsWith(prefix));
/** What a box begins with, unless something was typed there before. */
export const start = (k, v) => { if (!kept.has(k)) setTyped(k, v); };

/* Nothing is redrawn under a finger or a keyboard. A redraw between press and release loses the click; one in the middle of dictating or composing writes the words twice.
   It waits until the click has landed, or the typing pauses, and then draws what is true by then. */
let down = null, release = 0, composing = false, until = 0, soon = 0;
const waiting = new Map(), redraw = new WeakMap(), later = () => { clearTimeout(soon); soon = setTimeout(flush, Math.max(0, until - Date.now())); };
const held = (root) => {
  const a = document.activeElement;
  return (down && root.contains(down)) || (a && a !== document.body && root.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && (composing || Date.now() < until));
};
/** How to draw `root` afresh, for when it had to wait. */
export const onHeld = (root, fn) => redraw.set(root, fn);
function flush() {
  const again = new Set();
  for (const [root, kids] of [...waiting]) {
    if (!root.isConnected) waiting.delete(root);
    else if (!held(root)) { waiting.delete(root); redraw.has(root) ? again.add(redraw.get(root)) : paint(root, ...kids); }
  }
  for (const fn of again) fn();
  if (waiting.size && !down && !composing) later();
}
const free = () => { until = 0; later(); };
const picker = (e) => e.tagName === 'SELECT' || e.type === 'date';
addEventListener('pointerdown', (e) => { clearTimeout(release); down = e.target; if (picker(e.target)) until = Date.now() + 10_000; }, true);
addEventListener('pointerup', () => { clearTimeout(release); release = setTimeout(() => { down = null; later(); }, 350); }, true);
addEventListener('pointercancel', () => { down = null; later(); }, true);
addEventListener('click', () => { down = null; later(); }, true);
addEventListener('blur', () => { down = null; later(); });
addEventListener('compositionstart', () => { composing = true; }, true);
addEventListener('compositionend', () => { composing = false; until = Date.now() + 1200; later(); }, true);
addEventListener('input', (e) => { if (!picker(e.target) && e.target.type !== 'checkbox') until = Date.now() + (e.inputType === 'insertDictationResult' ? 6000 : 1200); }, true);
addEventListener('change', (e) => { if (picker(e.target)) free(); }, true);
addEventListener('keydown', (e) => {
  // A key that is held down presses once. Otherwise it would go on through whatever stands there next.
  if (e.key === 'Enter' && e.repeat && e.target?.tagName === 'BUTTON') e.preventDefault();
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) free();
}, true);

/* Where the keyboard is. A press often takes its own button away. The keyboard then goes to what stands there instead: in the same row, else to the receipt, else to the next row that still asks something.
   A row says which one it is with `data-row`, and that it asks something with `data-ask`. Only somebody who stood on a button is moved. */
const keyOf = (e) => e.dataset.keep ?? e.dataset.f, rowsOf = (root) => [...root.querySelectorAll('[data-row]')];
function stand(root) {
  const a = document.activeElement;
  if (!a || !root.contains?.(a)) return null;
  const pressed = a.tagName === 'BUTTON', row = a.closest?.('[data-row]');
  return {
    key: keyOf(a), sel: 'selectionStart' in a && a.type !== 'checkbox' ? [a.selectionStart, a.selectionEnd] : null, on: a === row, row: row?.dataset.row, next: a.dataset.next, pressed,
    beside: row ? rowsOf(row.parentNode).map((r) => r.dataset.row) : [], had: row ? [...row.querySelectorAll('button')].map(keyOf) : [],
  };
}
function land(root, was) {
  const all = [...root.querySelectorAll('[data-keep],[data-f]')], named = (k) => k && all.find((e) => keyOf(e) === k && !e.disabled), same = named(was.key);
  if (same) {
    same.focus({ preventScroll: true });
    if (was.sel && was.sel[0] !== null) try { same.setSelectionRange(...was.sel); } catch { /* not a text field */ }
    return;
  }
  if (!was.pressed && !was.on) return;
  const rows = rowsOf(root), here = was.row && rows.find((r) => r.dataset.row === was.row), stay = (r) => { r.tabIndex = -1; r.focus(); };
  if (here && was.on) return stay(here);
  if (here) {
    // What was not there before is what replaced it. If nothing is new, the one that stood beside it.
    const can = [...here.querySelectorAll('button')].filter((b) => !b.disabled), at = was.had.indexOf(was.key), far = (b) => Math.abs(was.had.indexOf(keyOf(b)) - at);
    const to = named(was.next) ?? can.find((b) => !was.had.includes(keyOf(b))) ?? can.sort((a, b) => far(a) - far(b))[0];
    if (to) return to.focus({ preventScroll: true });
  }
  const said = root.querySelector('.receipt');
  if (said) return said.focus();
  // The row itself and not its first button, so that a second press of Enter answers nothing that was not read.
  const at = was.beside.indexOf(was.row), asks = rows.filter((r) => 'ask' in r.dataset && r.dataset.row !== was.row);
  const to = [...was.beside.slice(at + 1), ...was.beside.slice(0, Math.max(at, 0)).reverse()].map((k) => asks.find((r) => r.dataset.row === k)).find(Boolean) ?? asks[0] ?? here;
  if (to) stay(to);
}
/** Swaps what is inside `root`, keeping focus and the caret where they were. */
export function paint(root, ...kids) {
  if (held(root)) { waiting.set(root, kids); if (!down) later(); return; }
  waiting.delete(root);
  const was = stand(root), scrolls = [...root.querySelectorAll('[data-scroll]')].map((e) => [e.dataset.scroll, e.scrollTop]);
  root.replaceChildren();
  add(root, kids);
  // What waited under a keyboard was made before the last letters were typed. The boxes show what is typed by now.
  for (const e of root.querySelectorAll('[data-keep]')) { const v = kept.get(e.dataset.keep); if (v === undefined) continue; if (e.type === 'checkbox') e.checked = v; else if (e.value !== v) e.value = v; }
  for (const [k, top] of scrolls) { const e = root.querySelector(`[data-scroll="${k}"]`); if (e) e.scrollTop = top; }
  if (was) land(root, was);
}

const PATHS = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>', moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z"/>', sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/>',
  gear: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>', mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>', stop: '<rect x="7" y="7" width="10" height="10" rx="2"/>', play: '<path d="M8 5v14l11-7z"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>', check: '<path d="m5 12.5 4.5 4.5L19 7"/>', out: '<path d="M7 17 17 7M9 7h8v8"/>', plus: '<path d="M12 5v14M5 12h14"/>', copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>', down: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
  video: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9 5 3-5 3z"/>', graphic: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m3 16 5-5 4 4 3-3 6 6"/>', post: '<path d="M5 6h14M5 11h14M5 16h8"/>', article: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  undo: '<path d="M9 7 4 12l5 5M4 12h10a6 6 0 0 1 0 12h-1" transform="translate(0 -3)"/>', bot: '<rect x="5" y="8" width="14" height="11" rx="3"/><path d="M12 8V4M9 13v1M15 13v1"/>', flag: '<path d="M6 21V4h11l-2 4 2 4H6"/>', back: '<path d="M15 5l-7 7 7 7"/>', clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3 2"/>', link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>',
};
/** The colours and letters of the look that is worn. The browser works out the style of the page again for each one it is asked, and a drawing asks for fifteen at a time, so each is asked once for each look. */
let worn = '';
const values = new Map();
export function css(name) {
  const d = document.documentElement.dataset, now = `${d.look} ${d.mode}`;
  if (now !== worn) { worn = now; values.clear(); }
  if (!values.has(name)) values.set(name, getComputedStyle(document.documentElement).getPropertyValue(name).trim());
  return values.get(name);
}
let less = null;
/** Nothing moves for somebody who asked for that, here or on their device. */
export const still = () => (less ??= matchMedia('(prefers-reduced-motion:reduce)')).matches || document.documentElement.dataset.motion === 'off';
export function icon(name, cls = '') {
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('class', `i ${cls}`);
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = PATHS[name] ?? ''; // our own constants only
  return s;
}
export function mark(name) {
  const s = document.createElementNS(SVG, 'svg'), u = document.createElementNS(SVG, 'use');
  u.setAttribute('href', `#${name}`);
  s.setAttribute('aria-hidden', 'true');
  s.append(u);
  return s;
}

/** The frame says here what the page shows (`words`), and draws what an answer brings along (`news`). */
export const page = { words: () => null, news: () => undefined };
export async function api(path, body) {
  let r;
  const has = body === undefined || path === 'pair' ? null : page.words();
  try {
    r = await fetch(`/api/${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', ...(has ? { 'x-page': has } : {}) }, body: JSON.stringify(body) });
  } catch {
    throw new Error('TensorSquare did not answer. Is it running?');
  }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== 'pair') window.dispatchEvent(new Event('unpaired'));
  if (!r.ok) throw Object.assign(new Error(j.error ?? `Something went wrong (${r.status}).`), { status: r.status });
  if (!j?.$page) return j;
  page.news(j.$page, has);
  return j.out;
}
/** Runs a press: the button waits, a mistake is said in plain words, and nothing is pressed twice. */
export function press(fn, done) {
  return async (e) => {
    e?.preventDefault?.();
    const b = e?.currentTarget?.tagName === 'FORM' ? e.currentTarget.querySelector('[type=submit],button:not([type=button])') : e?.currentTarget;
    if (b?.getAttribute?.('aria-busy') === 'true') return;
    b?.setAttribute?.('aria-busy', 'true');
    // What the last press came to may not be so any more after this one. What went wrong, and a way back, stay.
    for (const t of said.filter((x) => !x.stays)) t.remove(), said.splice(said.indexOf(t), 1);
    until = 0;
    try {
      const r = await fn(e);
      if (done) toast(typeof done === 'function' ? done(r) : done);
      return r;
    } catch (x) {
      toast(x.message, true);
    } finally {
      b?.removeAttribute?.('aria-busy');
    }
  };
}
const said = [];
export function toast(text, bad = false, action) {
  if (!text) return;
  const t = h('div.toast', { class: bad ? 'bad' : '' }, h('span', null, text), action && h('button', { onclick: async () => {
    // The button goes with its message. Whoever stood on it lands on what the press brought up.
    const here = t.contains(document.activeElement), done = action[1]();
    t.remove();
    if (!here) return;
    await done;
    const at = document.activeElement, main = $('#v-page');
    if (main && (!at || at === document.body)) { const rows = rowsOf(main), to = rows.find((r) => r.dataset.row.startsWith('card:')) ?? rows.find((r) => 'ask' in r.dataset); if (to) { to.tabIndex = -1; to.focus(); } }
  } }, action[0]));
  t.stays = bad || !!action;
  const box = $('#toasts');
  // The newest matter most. A pile of them would cover what the owner is about to press.
  said.push(t);
  while (said.length > (window.innerWidth < 720 ? 1 : 2)) said.shift().remove();
  box.append(t);
  // Shown again each time, so it sits above a dialog that opened later.
  if (box.matches(':popover-open')) box.hidePopover();
  box.showPopover();
  setTimeout(() => t.remove(), bad ? 9000 : 4500);
}
export const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
export const nf = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M` : n >= 1e4 ? `${Math.round(n / 1000)}k` : Math.round(n * 10) / 10 === n ? n.toLocaleString('en-US') : n.toFixed(1));
/** Two numbers beside each other, with just enough decimals that their difference stays what it is. */
export function pair(a, b) {
  const off = Math.abs(a - b) * 0.02 + 1e-12;
  let d = 0;
  while (d < 6 && [a, b].some((x) => Math.abs(Number(x.toFixed(d)) - x) > off)) d++;
  return [a, b].map((x) => x.toLocaleString('en-US', { maximumFractionDigits: d }));
}
export function ago(t) {
  const s = (Date.now() - t) / 1000, f = s < 0, a = Math.abs(s);
  const w = a < 50 ? 'a moment' : a < 3000 ? plural(Math.max(1, Math.round(a / 60)), 'minute') : a < 79_200 ? plural(Math.max(1, Math.round(a / 3600)), 'hour') : plural(Math.max(1, Math.round(a / 86_400)), 'day');
  return f ? `in ${w}` : a < 50 ? 'just now' : `${w} ago`;
}
// Made once: making one costs more than a hundred dates.
const DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }), YEARS = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
export const day = (t) => { const d = new Date(t); return Number.isNaN(+d) ? '' : (d.getFullYear() === new Date().getFullYear() ? DAY : YEARS).format(d); };
/** Where T3 Code is likely to be. The browser has to open it too, so another device needs its https address. */
const near = ['localhost', '127.0.0.1'].includes(location.hostname);
export const T3 = near
  ? { at: 'http://127.0.0.1:3773', like: 'http://127.0.0.1:3773', hint: 'The address you open T3 Code with. On this machine it is usually http://127.0.0.1:3773.' }
  : { at: '', like: `https://${location.hostname}:8443`, hint: 'The https:// address you open T3 Code with on this device.' };
/** Numbers in words, for headlines. */
export const word = (n) => ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'][n] ?? String(n);

export const btn = (label, onclick, o = {}) => h(`button.btn${o.main ? '.main' : ''}${o.quiet ? '.quiet' : ''}`, { type: 'button', onclick, disabled: o.disabled, title: o.title, 'data-f': o.f ?? label, 'data-next': o.next }, o.icon && icon(o.icon), label);
export const chip = (text, kind = '') => h('span.chip', { class: kind }, text);
export const field = (label, control, hint) => h('label.field', null, h('span', null, label), control, hint && h('small', null, hint));
/** A photo is stored as the camera was held, and a note in the file says how to turn it. The Square takes such notes out, so it is turned here, before it is sent. What is no JPEG goes as it is. */
export async function upright(file) {
  if (file.type !== 'image/jpeg') return file;
  const no = () => { throw new Error('That file is not a picture.'); }, b = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(no), f = Math.min(1, 3840 / Math.max(b.width, b.height)), c = h('canvas', { width: Math.round(b.width * f), height: Math.round(b.height * f) });
  c.getContext('2d').drawImage(b, 0, 0, c.width, c.height);
  b.close?.();
  return (await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.92))) ?? no();
}
export const pid = (p) => `${p.machine}/${p.id}`;
/** Which project was chosen. Remembered by what it is, not by its place in a list that changes. One that is gone is never swapped for another without saying so. `must`: there has to be one. */
export function chosen(key, ps, must = false) {
  const had = typed(key, null), p = had === null ? ps[0] ?? null : ps.find((x) => pid(x) === had) ?? null;
  if (!p && (must || lost(key, ps))) throw new Error(ps.length ? 'Choose a project first.' : 'Open a project in T3 Code first.');
  return p;
}
/** The one that was chosen is not there any more. */
export const lost = (key, ps) => ![null, 'none'].includes(typed(key, null)) && !ps.some((p) => pid(p) === typed(key, null));
export function places(key, ps, o = {}) {
  if (typed(key, null) === 'none' && !o.none) forget(key);
  return h('select', { keep: key, value: ps[0] ? pid(ps[0]) : 'none', onchange: o.change }, lost(key, ps) && h('option', { value: typed(key) }, 'That project is gone. Choose one'), ps.map((p) => h('option', { value: pid(p) }, o.name?.(p) ?? p.title)), o.none && h('option', { value: 'none' }, o.none));
}
export const toggle = (label, on, change, hint) => h('label.toggle', null, h('span', null, h('b', null, label), hint && h('small', null, hint)), h('input', { type: 'checkbox', role: 'switch', checked: on, onchange: (e) => change(e.currentTarget.checked, e.currentTarget) }), h('i'));
export async function copy(text, said = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(said);
  } catch {
    toast('Your browser did not allow copying. Select the text and copy it.', true);
  }
}

/** A dialog. Escape and the backdrop close it; focus goes back where it was, or to what stands there by then. */
export function open(content, o = {}) {
  const from = document.activeElement, was = from?.closest && document.body?.contains?.(from) ? stand(document.body) : null, d = h(`dialog.${o.side ? 'side' : o.full ? 'full' : 'box'}`, { 'aria-label': o.label ?? 'Dialog' });
  const close = () => d.close();
  d.addEventListener('close', () => { d.remove(); was && from.isConnected === false ? land(document.body, was) : from?.focus?.(); o.onclose?.(); });
  // `holds`: something stands in it that is nowhere else. Then it goes with a press on a button that says so, and not with a click beside it or Escape.
  d.addEventListener('click', (e) => { if (e.target === d && !o.holds?.()) close(); });
  d.addEventListener('cancel', (e) => { if (o.holds?.()) { e.preventDefault(); toast('What you typed is only in this window. Press Close to throw it away.'); } });
  add(d, [content(close)]);
  $('#layer').append(d);
  d.showModal();
  return { el: d, close, paint: (...kids) => paint(d, ...kids) };
}
export function confirm(title, text, yes) {
  return new Promise((ok) => {
    let v = false;
    open((close) => h('div.pad', null, h('h2', null, title), h('p', null, text), h('div.acts', null, btn(yes, () => { v = true; close(); }, { main: true }), btn('Cancel', close, { quiet: true }))), { label: title, onclose: () => ok(v) });
  });
}
