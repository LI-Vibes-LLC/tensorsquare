// The frame around everything: signing in, the two tabs, the Square, Ctrl K, looks, and keeping screens fresh.
import { $, ago, api, btn, css, h, icon, mark, onHeld, open, page, paint, plural, press, snap, still, toast, typed, word, forgetAll } from './ui.js';
import { drawScene, SquareView } from './square.js';
import * as make from './make.js';
import * as share from './share.js';
import * as hear from './hear.js';
import * as learn from './learn.js';
import * as five from './five.js';
import * as bank from './bank.js';
import * as loop from './loop.js';
import * as site from './site.js';
import * as tests from './tests.js';
import * as packs from './packs.js';
import { settingsView } from './settings.js';
import { reportDialog } from './report.js';
import { ask as askUpdate } from './updates.js';
import { guide } from './agents.js';

const root = document.documentElement;
/* What was read of the server's data while a place on the screen was drawn. News about other parts then leaves that place alone: a long list, and what somebody marked in it, stay as they are. */
let reading = null;
const watched = (data) => new Proxy(data, { get: (d, t) => (reading?.add(t), d[t]) });
let held = watched({});
export const S = { me: null, tab: 'square', side: 0, view: 'home', get data() { return held; }, set data(d) { held = watched(d); }, demo: false };
const SIDES = [['Make', make], ['Share', share], ['Hear', hear], ['Learn', learn]];
const ALL = ['make', 'share', 'hear', 'learn', 'five', 'night', 'blocks', 'loop', 'github', 'site', 'tests', 'packs', 'bank', 'settings'];
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const VIEWS = ['make', 'share', 'hear', 'learn'];
/** One page with three views: ideas on their way round, the roadmap, and GitHub. */
const LOOP = ['loop', 'roadmap', 'github'];
const ctx = { S, load, go, render, openPalette, openTask: (m, t) => make.openTask(ctx, m, t), openPiece: (id) => { go('share'); void load('share').then(() => share.studio(ctx, id)); } };

/* ---- data ---- */
// A read that takes more than its name: TensorBank asks for one part, one project and how many.
const QUERY = { bank: () => bank.query(), five: five.query, share: share.query, night: share.nightQuery, hear: hear.query, learn: learn.query, loop: loop.query };
const asked = {}, marks = {};
/** In which words a part is asked for right now. */
export const words = (t) => QUERY[t]?.() ?? '';
/** What came for one part. Says whether there is something to draw: this part, or ('*') everything. */
function took(t, r) {
  const failed = !!S.fail?.[t];
  if (r.error) { (S.fail ??= {})[t] = r.error; return '*'; }
  if (failed) delete S.fail[t];
  if (r.same) return failed && '*';
  marks[t] = r.mark;
  S.data[t] = r.data;
  // Settings changed on another device apply here too, unless the owner is trying looks right now.
  if (t === 'settings' && r.data.settings) { S.me.settings = r.data.settings; if (!$('dialog[aria-label="Looks"]')) wear(r.data.settings); }
  return failed || t === 'settings' ? '*' : t;
}
/** Reads these parts again, all in one request, and what is still the same is not sent. Gives back what is new, or nothing. */
async function read(all) {
  // What came with the answer to a press a moment ago is as new as it gets.
  const topics = all.filter((t) => fresh.get(t) !== words(t));
  if (!topics.length) return null;
  for (const t of topics) old.delete(t);
  // Only the newest read of a topic is shown, so a slow old reply never paints over a newer one.
  const turns = [...new Set(topics)].map((t) => [t, (asked[t] = (asked[t] ?? 0) + 1)]);
  const got = await api(`several?${turns.map(([t]) => `${t}=${encodeURIComponent(asks(t))}`).join('&')}`).catch((e) => Object.fromEntries(turns.map(([t]) => [t, { error: e.message }])));
  const news = turns.filter(([t, n]) => n === asked[t] && S.me?.paired && got[t]).map(([t]) => took(t, got[t])).filter(Boolean);
  return news.length ? news : null;
}
const asks = (t) => `${words(t)}${S.data[t] && marks[t] ? `&was=${marks[t]}` : ''}`;
/** Parts that came with the answer to a press, in these words, for as long as the code after that press runs on. */
const fresh = new Map();
const wide = (t) => t === 'bank' && !['bank', 'settings'].includes(S.view) && !$('dialog');
page.words = () => (S.me?.paired && known && !S.lost ? `known=${known}&${ALL.filter((t) => S.data[t] && !S.fail?.[t] && !old.has(t) && !wide(t)).map((t) => `${t}=${encodeURIComponent(asks(t))}`).join('&')}` : null);
page.news = ({ at, parts, rest }, sent) => {
  if (!S.me?.paired) return;
  known = at;
  const was = new URLSearchParams(sent), again = rest.filter((t) => (wide(t) ? (old.add(t), false) : true));
  let news = false;
  for (const [t, r] of Object.entries(parts)) {
    // Somebody asked for more of it while the press was on its way. Then this is the answer to an older question.
    if (was.get(t).replace(/&was=\w+$/, '') !== words(t)) { again.push(t); continue; }
    asked[t] = (asked[t] ?? 0) + 1;
    fresh.set(t, words(t));
    news = took(t, r) || news;
  }
  setTimeout(() => fresh.clear());
  if (again.length) void read(again).then((more) => more && render());
  if (news) render();
};
export async function load(...topics) {
  await read(topics);
  render();
}
let stream = null, known = null, hangUp = 0;
/** Parts that changed since they were read. They are read again when they are wanted. */
const old = new Set();
/** `since`: up to where this page knows what happened. What came between is told first. */
function live(since) {
  stream?.close();
  known = since ?? known;
  const es = (stream = new EventSource(`/api/events${since ? `?since=${since}` : ''}`));
  watching();
  // What the five minutes turned into depends on the agent and the draft, so it follows them. Nothing is drawn again when nothing on it changed.
  es.onmessage = (e) => {
    // The answer to a press may have brought this already.
    const [run, n] = (e.lastEventId || '').split('.'), [mine, had] = (known ?? '').split('.');
    if (run && run === mine && Number(n) <= Number(had)) return;
    known = e.lastEventId || known;
    // The server says which parts follow from which.
    const all = new Set(JSON.parse(e.data).filter((x) => ALL.includes(x)));
    // TensorBank's list is long and changes with every note an agent saves. While nothing on the screen shows it, it is only known to be old.
    if (all.has('bank') && wide('bank')) all.delete('bank'), old.add('bank');
    if (all.size) void read([...all]).then((news) => news && render(news));
  };
  es.onopen = () => {
    if (!S.lost) return;
    S.lost = false;
    void load(...ALL);
    // It came back as another version: this page still holds the old one's screens. What was typed is kept over a reload.
    void api('me').then((m) => { if (m.paired && m.version !== S.me.version) $('dialog') ? toast('TensorSquare was updated.', false, ['Show the new version', () => location.reload()]) : location.reload(); }, () => undefined);
  };
  es.onerror = () => { if (!S.lost) { S.lost = true; render(); } };
  seen(); // it may have been opened behind another one
}

/* A page that nobody sees listens to nothing, so the Square looks at T3 Code as rarely as if it was closed. Half a minute after it went out of sight it hangs up. As soon as it is looked at, it hears what it missed. */
function seen() {
  clearTimeout(hangUp);
  if (document.hidden) hangUp = setTimeout(() => { if (!stream || !document.hidden) return; stream.close(); stream = null; }, 30_000);
  else if (!stream && S.me?.paired && known) live(known);
}
addEventListener('visibilitychange', seen);

/* ---- where we are ---- */
export function go(view, side) {
  const [tab, v, k] = view === 'bank' ? ['bank', 'bank', S.side] : view === 'settings' ? [S.tab, 'settings', S.side] : VIEWS.includes(view) ? ['square', 'home', VIEWS.indexOf(view)] : ['square', view, side ?? S.side];
  Object.assign(S, { tab, view: v, side: k });
  const hash = v === 'home' ? VIEWS[k] : v;
  if (location.hash.slice(1) !== hash) history.pushState(null, '', `#${hash}`);
  render();
  scrollTo(0, 0);
}
function fromHash() {
  const v = location.hash.slice(1);
  if (VIEWS.includes(v)) Object.assign(S, { tab: 'square', view: 'home', side: VIEWS.indexOf(v) });
  else if (v === 'bank') Object.assign(S, { tab: 'bank', view: 'bank' });
  else if (LOOP.includes(v) || v === 'site' || v === 'tests' || v === 'packs') Object.assign(S, { tab: 'square', view: v });
  else if (v === 'five' || v === 'settings') Object.assign(S, { view: v, tab: S.tab });
}
addEventListener('popstate', () => { fromHash(); render(); });
/** The one link of the setup, pasted where the Square stands already: only what is behind the # changes then, and the page does not come anew by itself. */
const LINK = /^#(?:pair=([A-Za-z0-9-]{8,20})(?:&t3=1)?|t3=1)$/;
addEventListener('hashchange', () => { if (LINK.test(location.hash)) location.reload(); else if (location.hash === '#report') theReport(); });
/** An agent gives the owner this address. The report opens over Make. */
const theReport = () => { if (location.hash !== '#report') return; history.replaceState(null, '', '/#make'); if (!$('dialog')) void press(() => reportDialog(ctx))({ currentTarget: document.body }); };

/** While somebody really looks, no phone has to be told that an agent waits. An open tab nobody looks at does not count. */
let moved = Date.now(), watcher = 0;
function watching() {
  if (watcher) return;
  for (const e of ['pointerdown', 'keydown', 'scroll', 'pointermove']) addEventListener(e, () => { moved = Date.now(); }, { passive: true, capture: true });
  const say = () => { if (document.visibilityState === 'visible' && Date.now() - moved < 120_000 && S.me?.paired) void api('look/here', {}).catch(() => undefined); };
  say();
  watcher = setInterval(say, 45_000);
}
/* ---- what the Square shows ---- */
function model() {
  const { data: d } = S, m = make.lights(d, ctx), first = (a, b) => 'nrd'.indexOf(a.state[0]) - 'nrd'.indexOf(b.state[0]), sides = [m, [...share.lights(d, ctx), ...tests.lights(d, ctx), ...packs.lights(d, ctx), ...site.lights(d, ctx)].sort(first), hear.lights(d, ctx), [...loop.lights(d, ctx), ...learn.lights(d, ctx)].sort(first)];
  const off = d.make?.machines.length > 0 && d.make.machines.every((x) => (S.demo ? x.status !== 'ok' : make.trouble(x)));
  const crew = m.filter((x) => x.state !== 'done').map((x) => ({ mood: x.state === 'need' ? 'wait' : 'build', title: x.title, go: x.go }));
  return { sides, side: S.view === 'home' ? S.side : -1, offline: off || S.lost, workers: crew.length ? crew : [{ mood: 'roam', title: 'Nobody is working right now', go: () => go('make') }] };
}
let cached = null;
const square = () => {
  if (!cached) { const outer = reading, rests = (reading = new Set()); try { cached = Object.assign(model(), { rests }); } finally { reading = outer; } }
  for (const t of cached.rests) reading?.add(t);
  return cached;
};

/** Everything that waits for the owner, wherever it is. The blocks of the Square say the same, but nobody can read a block on a phone. */
const waiting = () => [0, 3, 2, 1].flatMap((i) => square().sides[i].filter((x) => x.state === 'need').map((x) => ({ g: 'Needs you', t: x.title, s: SIDES[i][0], run: () => (x.go ? x.go() : go(VIEWS[i])) })));

function headline() {
  const m = square(), needs = m.sides.map((s) => s.filter((x) => x.state === 'need').length), d = S.data;
  if (S.lost) return ['TensorSquare is not answering.', 'Trying again.'];
  if (d.make && !d.make.machines.length) return ['Your Square is empty.', 'Connect T3 Code to light it.'];
  return SIDES[S.side][1].headline(d, needs[S.side]);
}

/* ---- the frame ---- */
let view = null, built = false;
function frame() {
  const app = $('#app');
  if (built) return;
  built = true;
  document.activeElement?.blur?.();
  const canvas = h('canvas.sq', { role: 'img', 'aria-label': 'The Square. Its four sides are Make, Share, Hear and Learn. Each lit block is one real thing. The panel beside it lists the same things.' }), tip = h('div.tip');
  view = new SquareView(canvas, square, tip);
  view.onhot = wake;
  paint(app,
    h('header.top', null,
      h('div.tabs', { role: 'tablist', 'aria-label': 'Product' }, h('button.tab', { id: 't-square', role: 'tab', onclick: () => go(VIEWS[S.side]) }, mark('sqm'), h('span', null, 'TensorSquare')), h('button.tab', { id: 't-bank', role: 'tab', onclick: () => go('bank') }, mark('tbm'), h('span', null, 'TensorBank'))),
      h('button.cmd', { onclick: () => openPalette() }, icon('search'), h('span', null, 'Find, ask or start'), h('kbd', null, /Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K')),
      h('div.right', null, h('span', { id: 'link' }), h('button.icon.wide', { id: 'mode', title: 'Light or dark', 'aria-label': 'Light or dark', onclick: mode }), h('button.icon', { title: 'Change the look', 'aria-label': 'Change the look', onclick: looks }, h('i.orb')), h('button.icon', { id: 'gear', title: 'Settings', 'aria-label': 'Settings', onclick: () => go('settings') }, icon('gear')))),
    h('main', { id: 'main' },
      h('section.home', { id: 'v-home' },
        h('h1', { id: 'line' }),
        h('div.grid', null,
          h('div.stage', null, h('div.sqbox', null, canvas, tip, h('nav.sides', { id: 'sides', 'aria-label': 'The four sides' })), h('div', { id: 'under' })),
          h('div.panel', { id: 'panel', 'data-scroll': 'panel' }))),
      h('section.page', { id: 'v-page', hidden: true })));
  for (const id of ['line', 'sides', 'under', 'panel', 'v-page', 'link', 'mode']) onHeld($(`#${id}`), render);
}
const from = new Map();
/** Draws one place, unless there is only news that it does not rest on. `also`: a few words of other data that it shows; it is drawn again when they read differently. */
function place(id, news, make, also = '') {
  const was = from.get(id);
  if (news && was?.also === also && !news.some((t) => t === '*' || was.rests.has(t))) return;
  const outer = reading, rests = (reading = new Set());
  try { paint($(`#${id}`), make()); } finally { reading = outer; }
  from.set(id, { rests, also });
}
/** `news`: only these parts of the data are new, and nothing else changed. Without it, everything is drawn. */
export function render(news = null) {
  if (!S.me?.paired) return;
  frame();
  cached = null;
  if (old.size && ['bank', 'settings'].includes(S.view)) void load(...old);
  const home = S.view === 'home';
  if (!LOOP.includes(S.view)) loop.leave();
  $('#t-square').setAttribute('aria-selected', S.tab === 'square');
  $('#t-bank').setAttribute('aria-selected', S.tab === 'bank');
  $('#v-home').hidden = !home;
  $('#v-page').hidden = home;
  paint($('#mode'), icon(root.dataset.mode === 'light' ? 'moon' : 'sun'));
  const newer = S.data.settings?.updates?.ready, gear = newer && !newer.failed ? `Settings. Version ${newer.version} is ready` : 'Settings';
  paint($('#gear'), icon('gear'), newer && !newer.failed && h('i.dot'));
  $('#gear').title = gear;
  $('#gear').setAttribute('aria-label', gear);
  // A machine with no sign-in here is never shown as working.
  const { trouble, signIn } = make, mk = S.data.make, bad = mk?.machines.find(trouble);
  paint($('#link'), S.demo ? h('span.link', null, h('i.dot'), 'Example data') : !mk ? '' : !mk.machines.length ? h('button.link', { onclick: () => go('settings') }, h('i.dot.need'), 'Connect T3 Code') : bad ? h('button.link', { onclick: () => go('settings') }, h('i.dot.need'), signIn(bad) ? `${bad.label}: sign in again` : `${bad.label} is offline`) : h('span.link', { title: mk.machines.map((m) => m.label).join(', ') }, h('i.dot.ok'), plural(mk.machines.length, 'machine')));
  if (home) {
    place('line', news, () => { const [a, b] = headline(); const all = waiting().length, here = square().sides[S.side].filter((x) => x.state === 'need').length; return [a, ' ', b && h('em', null, b), all > here && !S.lost && h('button.all', { 'data-f': 'all', onclick: () => openPalette() }, `${all} on all sides`)]; });
    place('sides', news, () => SIDES.map(([name], i) => h(`button.s${i}`, { 'aria-pressed': String(i === S.side), 'data-f': `side${i}`, onclick: () => go(VIEWS[i]) }, name, square().sides[i].some((x) => x.state === 'need') && h('i.dot.need', { title: 'Something here needs you' }))));
    place('under', news, () => { const f = S.data.five, on = S.me.settings.five; return [
      on && f?.questions.length ? h('button.five', { onclick: () => go('five') }, h('span.mic', null, icon('mic')), h('span', null, h('b', null, f.left ? 'Start my five minutes' : 'Your five minutes are done'), h('small', null, f.left ? `${word(f.left)} ${f.left === 1 ? 'question' : 'questions'} about what really happened` : 'See what your answers became'))) : null,
      loop.door(ctx),
      h('div.key', null, h('span', null, h('i'), 'Done or live'), h('span', null, h('i.g'), 'Under way'), h('span', null, h('i.n'), 'Needs you'))]; });
    // Said in words here, because on a phone the top bar has room for a dot only.
    const away = !S.demo && bad && [signIn(bad) ? `${bad.label} needs you to sign in again.` : `${bad.label} is offline.`, bad.last_ok ? ` What you see from it is from ${ago(bad.last_ok)}.` : ''];
    place('panel', news, () => [away && h('button.away', { onclick: () => go('settings') }, h('i.dot.need'), h('span', null, ...away)), S.fail?.[VIEWS[S.side]] ? problem(S.fail[VIEWS[S.side]]) : S.data[VIEWS[S.side]] ? SIDES[S.side][1].panel(ctx) : h('p.muted', null, 'Loading')], String(away));
  } else {
    const p = $('#v-page');
    p.className = `page p-${LOOP.includes(S.view) ? 'loop' : S.view}`;
    place('v-page', news, () => (S.view === 'bank' ? bank.page(ctx) : S.view === 'five' ? five.page(ctx) : LOOP.includes(S.view) ? loop.page(ctx) : S.view === 'site' ? site.page(ctx) : S.view === 'tests' ? tests.page(ctx) : S.view === 'packs' ? packs.page(ctx) : settingsView(ctx)));
  }
}
const problem = (text) => h('div.empty', null, h('b', null, 'This part did not load'), h('p', null, text), btn('Try again', () => load(...ALL)));

/* ---- looks ---- */
const LOOKS = [['binary', 'Binary'], ['sound', 'The Sound'], ['aurora', 'Aurora'], ['rain', 'Rainy Tokyo'], ['ember', 'Ember']];
function wear(s) {
  root.dataset.look = s.look;
  root.dataset.mode = s.mode === 'auto' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : s.mode;
  root.dataset.motion = s.motion ? 'on' : 'off';
  $('meta[name=theme-color]').content = css('--bg');
}
const save = async (patch) => { S.me.settings = await api('settings/set', { patch }); wear(S.me.settings); render(); };
export const saveSettings = save;
const mode = press(() => save({ mode: root.dataset.mode === 'dark' ? 'light' : 'dark' }));
function looks() {
  const was = S.me.settings.look;
  let kept = false;
  open((close) => {
    const body = h('div.pad'), draw = () => paint(body, h('h2', null, 'Looks'), h('p.muted', null, 'The page changes behind this as you pick.'),
      h('div.looks', null, LOOKS.map(([k, name]) => h('button.look', { 'data-k': k, 'aria-pressed': String(root.dataset.look === k), onclick: () => { root.dataset.look = k; draw(); } }, h('span.pic', null, h('i.d', null, mark('sqm')), h('i.l', null, mark('sqm'))), h('span', null, name)))),
      h('div.modes', { role: 'group', 'aria-label': 'Light or dark' }, [['dark', 'Dark'], ['light', 'Light'], ['auto', 'As this device']].map(([k, name]) => h('button', { 'data-f': `m${k}`, 'aria-pressed': String((S.me.settings.mode ?? 'auto') === k), onclick: press(async () => { await save({ mode: k }); draw(); }) }, name))),
      h('label.toggle', null, h('span', null, h('b', null, 'Motion'), h('small', null, 'Turn it off for a still page')), h('input', { type: 'checkbox', role: 'switch', checked: root.dataset.motion !== 'off', onchange: (e) => { root.dataset.motion = e.target.checked ? 'on' : 'off'; } }), h('i')),
      h('div.acts', null, btn('Use this look', press(async () => { kept = true; await save({ look: root.dataset.look, motion: root.dataset.motion !== 'off' }); close(); }), { main: true }), btn('Cancel', close, { quiet: true })));
    draw();
    return body;
  }, { side: true, label: 'Looks', onclose: () => { if (!kept) wear({ ...S.me.settings, look: was }); } });
}

/* ---- Ctrl K ---- */
function openPalette(mode = 'find', text = '') {
  if ($('dialog.pal')) return;
  if (old.size) void read([...old]);
  let m = mode, sel = 0, items = [], answer = null, run = 0, away = null, next = null, showed = '', hasty = false;
  /** Asks at once, and one question at a time: what is typed while an answer is on its way is asked when it is there. So nothing waits for a clock, and a slow line is never flooded. */
  const look = async (v, then) => {
    next = [v, then];
    if (away) return;
    while (next) {
      const [q, done] = next;
      next = null;
      away = api(`find?q=${encodeURIComponent(q)}`).catch(() => null);
      const r = await away;
      away = null;
      if (r) done(r);
    }
    // Enter came before the answer. It is about what these words find, never about what stood there for fewer of them.
    if (hasty && showed === q.value.trim()) act(sel);
    hasty = false;
  };
  const q = h('input', { type: 'text', autocomplete: 'off', spellcheck: false, value: text, placeholder: 'Find, ask or start', 'aria-label': 'Find, ask or start', 'data-f': 'pal' }), list = h('div.res', { role: 'listbox' }), foot = h('div.foot'), tabs = h('div.modes');
  const places = [['Make', 'make'], ['Share', 'share'], ['Hear', 'hear'], ['Learn', 'learn'], ['My five minutes', 'five'], ['The Loop', 'loop'], ['Roadmap', 'roadmap'], ['GitHub', 'github'], ['Model tests', 'tests'], ['Feedback for an app you use', 'packs'], ['Your website', 'site'], ['TensorBank', 'bank'], ['Settings', 'settings']].filter(([, k]) => S.me?.settings?.more !== false || !['tests', 'packs', 'site'].includes(k));
  const dlg = open(() => h('div.palbox', null, h('div.palq', null, icon('search'), q), tabs, list, foot), { label: 'Find, ask or start' });
  dlg.el.classList.add('pal');
  const act = (i) => { const it = items[i]; if (!it) return; if (!it.stay) dlg.close(); it.run(); };
  const draw = () => {
    const g = [];
    let last = '';
    items.forEach((it, i) => { if (it.g !== last) g.push(h('div.g', null, last = it.g)); g.push(h('button', { role: 'option', id: `o${i}`, 'aria-selected': String(i === sel), onclick: () => act(i), onmousemove: () => { if (sel !== i) { sel = i; draw(); } } }, it.icon && icon(it.icon), h('span.x', null, it.t), h('span.s', null, it.s ?? ''))); });
    paint(tabs, [['find', 'Find'], ['ask', 'Ask TensorBank'], ['start', 'Start a task']].map(([k, n]) => h('button', { 'aria-pressed': String(k === m), onclick: () => { m = k; answer = null; search(); q.focus(); } }, n)));
    paint(list, answer, g.length ? g : !answer && h('p.muted.pad', null, m === 'start' ? 'Type what should happen. You check it before it starts.' : m === 'ask' ? 'Ask what you decided, promised or said.' : 'Nothing found.'));
    paint(foot, h('span', null, h('kbd', null, 'Tab'), answer && m === 'ask' ? ' goes into it' : ' changes mode'), h('span', null, h('kbd', null, '↵'), m === 'find' ? ' opens it' : m === 'ask' ? ' asks' : ' goes on'), h('span', null, h('kbd', null, 'Esc'), ' closes'));
    list.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  };
  const search = () => {
    const v = q.value.trim(), n = ++run;
    sel = 0;
    if (m === 'start') items = v ? [{ g: 'Start', t: v, s: 'Choose where', icon: 'plus', run: () => make.startDialog(ctx, v) }] : [];
    else if (m === 'ask') items = v ? [{ g: 'Ask', t: v, s: 'TensorBank', icon: 'search', stay: true, run: async () => { answer = h('p.muted.pad', null, 'Looking'); draw(); const n = run; try { const asked = q.value.trim(), show = (a, to) => { answer = bank.answerCard(ctx, a, dlg.close, asked, show); draw(); if (to) list.querySelector('.answer')?.focus(); }; const a = await api('bank/ask', { q: asked }); if (n === run) show(a); } catch (e) { if (n === run) { answer = h('p.pad.badtext', null, e.message); draw(); } } } }] : []; // typed on meanwhile: that answer belongs to other words
    else {
      const has = (t) => !v || t.toLowerCase().includes(v.toLowerCase()), newer = S.data.settings?.updates?.ready;
      const p = places.filter(([t]) => has(t)).map(([t, k]) => ({ g: 'Go to', t, run: () => go(k) }));
      if (newer && has(`Update to ${newer.version}`)) p.push({ g: 'New version', t: `Update to ${newer.version}`, run: () => askUpdate(ctx, newer) });
      // With nothing typed: all that waits for the owner, from all four sides, agents that stand still first.
      // What was found for the letters before stays until the next answer is there, a few milliseconds later. Nothing jumps.
      if (v.length < 2 || !showed || !v.startsWith(showed)) { items = v ? p : [...waiting(), ...p]; showed = ''; }
      if (v.length > 1) void look(v, (r) => {
        if (n !== run) return;
        showed = v;
        items = [...(r.how ? [{ g: 'How to', t: r.how, s: 'Read it', icon: 'search', run: () => void press(() => guide(ctx, v))({ currentTarget: q }) }] : []), ...r.tasks.map((t) => ({ g: 'Tasks', t: t.title, s: make.STATUS[t.status] ?? t.status, icon: 'play', run: () => make.openTask(ctx, t.machine, t.thread_id) })), ...r.pieces.map((x) => ({ g: 'Share', t: x.title, s: x.kind, icon: x.kind, run: () => { go('share'); void share.studio(ctx, x.id); } })), ...(r.tests ?? []).map((x) => ({ g: 'Share', t: x.title, s: 'Model test', icon: 'flag', run: () => void tests.show(ctx, x.id) })), ...r.episodes.map((x) => ({ g: 'Share', t: `Episode ${x.n}: ${x.title}`, s: 'The Night Shift', icon: 'video', run: () => { go('share'); void share.episode(ctx, x.id); } })), ...r.heard.map((x) => ({ g: 'Hear', t: x.text, s: x.handle ? `@${x.handle}` : '', icon: 'bot', run: () => { go('hear'); hear.openHeard(x); } })), ...r.ideas.map((x) => ({ g: 'The Loop', t: x.title, s: { ready: 'Yes or no?', building: 'Being built', shipped: 'Out', told: 'Out', done: 'Been round', no: 'Turned down', later: 'Not now' }[x.state] ?? 'Under way', icon: 'gear', run: () => loop.show(ctx, x.id) })), ...r.github.map((x) => ({ g: 'GitHub', t: x.title, s: `#${x.n}${x.state === 'closed' ? ', closed' : ''}`, icon: 'out', run: () => window.open(`https://github.com/${x.repo}/${x.kind === 'pr' ? 'pull' : 'issues'}/${x.n}`, '_blank', 'noopener') })), ...r.memory.map((x) => ({ g: 'TensorBank', t: x.text, s: x.outdated ? 'Old' : bank.LEVEL[x.level] ?? '', icon: 'search', run: () => { go('bank'); void bank.openItem(ctx, x.id); } })), ...p, { g: 'Do', t: `Ask TensorBank: ${v}`, stay: true, icon: 'search', run: () => { m = 'ask'; search(); act(0); } }, { g: 'Do', t: `Start a task: ${v}`, icon: 'plus', run: () => make.startDialog(ctx, v) }, ...(v.split(/\s+/).length > 2 ? [{ g: 'Do', t: `Settle: ${v}`, s: 'For every agent', icon: 'check', run: () => bank.settleThis(ctx, v) }] : []), { g: 'Do', t: `Keep for the Loop: ${v}`, icon: 'link', run: () => loop.dropDialog(ctx, v) }];
        draw();
      });
    }
    draw();
  };
  q.addEventListener('input', () => { answer = null; hasty = false; search(); });
  dlg.el.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, Math.min(items.length - 1, sel + (e.key === 'ArrowDown' ? 1 : -1))); draw(); }
    if (e.key === 'Enter' && e.target === q && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); if (m === 'find' && away && showed !== q.value.trim()) hasty = true; else act(sel); }
    // With an answer on the screen Tab walks into it, so everything in it can be pressed. The other modes are the three buttons above it.
    if (e.key === 'Tab' && e.target === q && !(answer && m === 'ask')) { e.preventDefault(); const o = ['find', 'ask', 'start']; m = o[(o.indexOf(m) + (e.shiftKey ? 2 : 1)) % 3]; answer = null; search(); }
  });
  search();
  q.focus();
  if (m === 'ask' && text) act(0);
}
/* Enter that picks a word in an input method (Japanese, Chinese, Korean, some phones) finishes the word. It never sends a form, on any screen. */
let composed = 0;
addEventListener('keydown', (e) => { composed = e.isComposing || e.keyCode === 229 ? Date.now() : 0; }, true);
addEventListener('pointerdown', () => { composed = 0; }, true);
addEventListener('submit', (e) => { if (Date.now() - composed < 100) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); if (S.me?.paired) $('dialog.pal') ? $('dialog.pal').close() : openPalette(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) || $('dialog') || !S.me?.paired) return;
  if (/^[1-4]$/.test(e.key)) go(VIEWS[e.key - 1]);
  if (e.key === '/') { e.preventDefault(); openPalette(); }
});

/* ---- pairing ---- */
function pairing(error) {
  built = false;
  paint($('#app'), h('div.pair', null, h('span.big', null, mark('sqm')), h('h1', null, 'Open your Square'),
    h('p', null, 'On the machine it runs on, type ', h('code', null, 'tensorsquare pair'), ' and put the code here. It works once, for ten minutes.'),
    h('form', { onsubmit: press(async () => { const was = snap(['code']); await api('pair', { code: typed('code'), zone: ZONE, name: `${/Mobi/.test(navigator.userAgent) ? 'Phone' : 'Computer'}, ${/Edg/.test(navigator.userAgent) ? 'Edge' : /Firefox/.test(navigator.userAgent) ? 'Firefox' : /Chrome/.test(navigator.userAgent) ? 'Chrome' : 'Safari'}` }); was.forget(); $('#toasts').replaceChildren(); await start(); }) },
      h('input.code', { keep: 'code', 'aria-label': 'Pairing code', placeholder: 'ABCDE-FGHJK', autocomplete: 'one-time-code', autocapitalize: 'characters', maxLength: 14, required: true }), h('button.btn.main', { type: 'submit' }, 'Open')),
    error && h('p.badtext', null, error)));
  $('.code')?.focus();
}
/* The session ended: on another device, by Sign out, or because it ran out. Nothing private stays, on screen, in memory or in this tab's storage.
   What can be reached is cleared at once. Then the page loads again, which ends what no screen here can reach: recordings, held files, a reply still on its way. */
const OUT = 'This browser was signed out. Make a new code.';
addEventListener('unpaired', () => {
  if (!S.me?.paired) return;
  S.me = { paired: false };
  stream?.close();
  stream = null;
  for (const d of document.querySelectorAll('dialog')) d.close();
  for (const m of document.querySelectorAll('audio, video')) { m.pause(); m.removeAttribute('src'); m.load(); }
  S.data = {};
  S.fail = undefined;
  cached = null;
  forgetAll();
  let reload = false;
  try {
    // Twice in a few seconds means this page cannot stay signed in, so it stops here instead of loading again and again.
    reload = Date.now() - Number(sessionStorage.getItem('ended') ?? 0) > 10_000;
    sessionStorage.clear();
    sessionStorage.setItem('ended', String(Date.now()));
  } catch { /* storage not allowed: nothing was kept there either */ }
  $('#toasts')?.replaceChildren();
  pairing(OUT);
  if (reload) location.reload();
});

/** What came with the page itself, for a browser that is signed in: everything the screens show to begin with. */
function arrived() {
  const e = $('#first');
  e?.remove();
  try { return JSON.parse(e.textContent); } catch { return null; }
}
async function start() {
  let first = arrived();
  const link = LINK.exec(location.hash), code = link?.[1], onward = !!link?.[0].endsWith('t3=1');
  if (code || onward) history.replaceState(null, '', '/');
  if (code) {
    await api('pair', { code, zone: ZONE, name: 'This computer' }).catch(() => undefined);
    first = null;
  }
  S.me = first?.me ?? await api('me');
  S.demo = S.me.demo;
  let ended = null;
  try { ended = sessionStorage.getItem('ended'); if (S.me.paired) sessionStorage.removeItem('ended'); } catch { /* not allowed */ }
  if (!S.me.paired) return pairing(code ? 'That link has already been used. Make a new code.' : ended ? OUT : null);
  wear(S.me.settings);
  // T3 Code sends the owner back here after they approve. This page finishes it, so the code never leaves this app.
  if (location.pathname === '/connect/t3') {
    const p = new URLSearchParams(location.search);
    history.replaceState(null, '', '/');
    if (p.get('error')) toast('T3 Code did not approve the connection.', true);
    else await api('t3/finish', { state: p.get('state'), code: p.get('code') }).then((r) => (r.canAct ? toast(`Connected to ${r.label}`) : toast(`Connected to ${r.label}, but only to look. To answer and start work from here, connect again and choose more than Read only.`, true)), (e) => toast(e.message, true));
  }
  // The one link of the setup: this browser is signed in now, so it goes on to T3 Code, which asks the owner. Used a second time it does the same, or nothing when T3 Code is connected.
  if (onward && !S.demo) {
    const at = make.t3At(await api('t3here').catch(() => null));
    if (at) try { return void (location.href = (await api('t3/connect', { address: at })).url); } catch (e) { toast(e.message, true); }
  }
  // A phone's Share button, or a bookmark, sends a link here. The owner still says yes to it.
  const q = new URLSearchParams(location.search), sentHere = ['keep_title', 'keep_text', 'keep'].map((k) => q.get(k)).filter(Boolean).join('\n');
  if (sentHere) history.replaceState(null, '', '/#loop');
  // A part that this page asks for in other words, such as the questions somebody is typing an answer to, is read by itself.
  const here = first ? ALL.filter((t) => first.parts[t] && words(t) === first.asked[t]) : [];
  for (const t of here) took(t, first.parts[t]);
  const reads = location.hash === '#report';
  if (reads) history.replaceState(null, '', '/#make');
  fromHash();
  render();
  const left = ALL.filter((t) => !here.includes(t));
  if (left.length) await load(...left);
  // `at` was said before anything was read, so nothing that happened since is missed.
  live(S.me.at);
  if (sentHere) loop.dropDialog(ctx, sentHere);
  if (reads) { history.replaceState(null, '', '/#report'); theReport(); }
}
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => S.me?.settings && wear(S.me.settings));

/* ---- the drawings ----
   Each picture is drawn as often as it changes to the eye, and in between the page sleeps. In its time a scene moves a pixel or less; only the rain falls so fast that it needs every one. */
const PACE = { binary: 250, aurora: 160, sound: 100, ember: 70, rain: 33 }, STEP = 80, REST = 1000;
/** Untouched for this long, everything goes on at a third of its pace, until a finger, a key or the pointer moves. */
const AWAY = 120_000;
let scene = 0, sleep = 0, wanted = 0, touched = performance.now();
function tick(n) {
  wanted = 0;
  if (document.hidden) return; // it goes on when somebody looks again
  const calm = still(), slow = n - touched > AWAY ? 3 : 1, pace = calm ? REST : (PACE[root.dataset.look] ?? 33) * slow;
  if (n - scene > pace - 9) { scene = n; drawScene($('#scene'), n); }
  let next = calm ? REST : Math.min(STEP * slow, pace);
  if (S.view === 'home' && built) view.draw(n);
  else if (S.view === 'loop') { if (loop.draw(n)) next = Math.min(next, 45); }
  else next = pace;
  sleep = setTimeout(wake, next - 8);
}
/** Draws at the next moment the screen takes a picture. */
function wake() {
  clearTimeout(sleep);
  wanted ||= requestAnimationFrame(tick);
}
addEventListener('visibilitychange', wake);
for (const e of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'focus']) addEventListener(e, () => { const was = touched; touched = performance.now(); if (touched - was > AWAY) wake(); }, { passive: true, capture: true });
wake();
setInterval(() => { if (!document.hidden && S.me?.paired && !document.querySelector('dialog')) render(); }, 60_000);
start().catch((e) => paint($('#app'), h('div.pair', null, h('h1', null, 'TensorSquare is not answering'), h('p', null, e.message), btn('Try again', () => location.reload(), { main: true }))));
export { ago };
