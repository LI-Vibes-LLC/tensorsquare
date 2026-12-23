// The Loop: ideas on their way round the Square, the roadmaps they make, and what GitHub says. One place, three views.
import * as B from './brief.js';
import { ago, api, aside, btn, chip, chosen, copy, css, day, field, forget, h, icon, nf, open, paint, pair, places, plural, press, sent, setAside, setTyped, snap, start, still, toast, toggle, typed, word } from './ui.js';

let older = 30, sel = null, saying = null, awaited = null, repo = null, dragged = null, every = false, links = 0, manyIssues = 30;
export const query = () => `older=${older}${links ? `&finds=${links}` : ''}${B.query()}`;
const DAY = 86_400_000;
/** Which side of the Square an idea is on, in the order it goes round: Hear, Learn, Make, Share. */
const SIDE = { found: 0, queued: 1, trying: 1, ready: 1, building: 2, shipped: 3, told: 3 };
const SIDES = [['Spotted', 'Hear', 'In the brief, waiting for your word'], ['Testing', 'Learn', 'In the queue, being tested, or waiting for your yes'], ['Building', 'Make', 'You said yes'], ['Out', 'Share', 'Finished, told or not']];
const LIGHT = { found: 'run', queued: 'run', trying: 'run', ready: 'run', building: 'run', shipped: 'done', told: 'done' };
const KIND = { build: 'gear', words: 'post', habit: 'clock' }, FORMAT = { post: ['A post', 'post'], video: ['A short video', 'video'], graphic: ['A picture', 'graphic'], article: ['An article', 'article'] };
const out = (href, text, cls = '.quiet') => h(`a.btn${cls}`, { href, target: '_blank', rel: 'noopener noreferrer' }, text, icon('out'));
/** Waits for a yes or no. One that was said yes to, where T3 Code gave no answer yet, waits for T3 Code and not for the owner. */
const decide = (i) => i.state === 'ready' && !i.stuck, ready = (d) => (d.loop?.ideas ?? []).filter(decide);
const idle = (t) => ['completed', 'idle'].includes(t?.status);
const HELPED = 'Did it help?', STUCK = 'Something is in the way';
/** What this idea needs from the owner, in a few words, or null. The first of these is what the Loop opens on. */
function needs(i) {
  if (i.state === 'ready') return i.stuck ? null : i.elsewhere ? 'Its place is another project now' : 'Yes or no?';
  if (i.state === 'queued' && i.asked) return 'It waits for your word';
  if (i.state === 'building') return i.task?.waiting ? 'The agent asks you something' : i.pr?.checks === 'failed' ? 'A check failed' : i.again?.said === 'not' ? 'It did not hold up' : i.kind === 'build' && idle(i.task) && !i.pr ? 'The agent is finished' : null;
  return ['shipped', 'told'].includes(i.state) && i.worth === null && (i.kind === 'habit' || Date.now() > i.asks) ? HELPED : null;
}
/** Where it stands and what comes next, for a list. */
const stands = (i) => needs(i) ?? ({ found: i.shown ? 'In the brief' : 'Its source could not be shown', queued: i.trial?.error || i.holds ? 'Waits in the queue' : 'In the queue', ready: STUCK, trying: i.stuck ? STUCK : i.kind === 'words' ? 'Being written' : 'Being tested now', building: i.stuck ? STUCK : i.kind === 'habit' ? 'Your week is running' : i.kind === 'words' ? 'In Share, for you to finish' : i.pr ? `Pull request #${i.pr.n} is open` : 'An agent is building it', shipped: i.piece ? 'The post waits in Share' : i.tell && !i.tell.no ? 'Out. Tell people?' : 'Out', told: 'Out, and counting', done: i.worth === null ? 'Nobody said whether it helped' : i.worth ? 'It helped' : 'It did not help', later: 'Not now', no: 'Turned down' })[i.state];
/** What a test counted, in one line. */
const counted = (t) => { if (!t || typeof t.before !== 'number' || typeof t.after !== 'number' || !t.unit) return null; const [a, b] = pair(t.before, t.after); return `From ${a} to ${b} ${t.unit}`; }, result = (i) => counted(i.trial);
/** One test from before the last one. It stays true that it was made, whatever came later. */
const tried = (t) => `Tested ${t.at ? ago(t.at) : 'before'}: ${{ yes: 'an agent says it helped', no: 'it did not help' }[t.worked] ?? 'not clear whether it helped'}. ${counted(t) ?? (t.summary ?? '').split(/(?<=[.!?])\s/)[0]}`.trim();

/* ---- what the home Square shows of it ---- */
export const lights = (d, ctx) => (d.loop?.ideas ?? []).filter((i) => ['ready', 'trying'].includes(i.state)).map((i) => ({ state: decide(i) ? 'need' : 'run', title: decide(i) ? `${i.title}. ${needs(i)}` : `${i.stuck ? STUCK : i.kind === 'words' ? 'Being written' : 'Being tested'}: ${i.title}`, go: () => show(ctx, i.id) }));
export function show(ctx, id) { sel = id; saying = null; ctx.go('loop'); }
const list = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);
/** What the coming night does, in one sentence. */
const night = (l) => {
  const t = l.tonight, does = t ? [t.tests && `tests ${plural(t.tests, 'idea')}`, t.sort && `sorts ${plural(t.sort, 'new thing')}`, t.tell && `writes about “${t.tell}”`, t.goal && `looks around for “${t.goal}”`].filter(Boolean) : [];
  return !t ? '' : does.length ? `it ${list(does)}` : t.full ? `it rests, because ${t.full} results wait for your yes or no` : t.crowd ? `it rests, because ${t.crowd} things wait in the brief` : 'it has nothing to do';
};
const says = (l) => {
  const n = l.ideas.filter(decide).length, other = l.ideas.filter((i) => i.state !== 'ready' && needs(i)), k = B.waits(l), q = B.queued(l).length;
  if (!l.aims.length && !l.ideas.length) return ['The Loop', 'Say what you are after, and paste in what you find'];
  if (n) return [`${word(n)} ${n === 1 ? 'result is' : 'results are'} in`, k.all ? `Yes or no? And ${k.all} in the brief` : 'Tested. Yes or no?'];
  if (other.length) return [needs(other[0]), other[0].title];
  if (k.all) return ['Your brief is ready', B.line(k)];
  if (B.out(l)) return [l.sorting ? 'An agent is sorting what came in' : 'An agent is looking around', 'You find it in the brief'];
  const on = l.ideas.filter((i) => i.state === 'trying' || (i.state === 'ready' && i.stuck));
  if (on.length) return on.every((i) => i.stuck) ? [STUCK, on[0].title] : [on.every((i) => i.kind === 'words') ? 'Writing a draft' : 'Testing an idea', 'You hear about it when it is done'];
  if (q) return [`${word(q)} in the queue`, l.on && l.tonight?.tests ? `Tested tonight at ${l.hour}:00` : l.blocked ?? (l.on ? 'It says there what it waits for' : 'Press Test now when you like')];
  return ['The Loop', l.on ? `Tonight at ${l.hour}:00 ${night(l)}` : 'Paste something in, or let it run every night'];
};
export function door(ctx) {
  const l = ctx.S.data.loop, g = ctx.S.data.github;
  if (!l) return null;
  const [a, b] = says(l), wait = (g?.repos ?? []).reduce((n, r) => n + r.needs.length, 0);
  return h('div.doors', null,
    h('button.loopdoor', { onclick: () => show(ctx, null) }, h('span.ringlet', { class: l.ideas.some(needs) ? 'need' : '' }, h('i'), h('i'), h('i'), h('i')), h('span', null, h('b', null, a), h('small', null, b))),
    h('button.quick', { onclick: () => ctx.go('roadmap') }, 'Roadmap'), h('button.quick', { onclick: () => ctx.go('github') }, 'GitHub', wait ? h('i.tally', { title: `${plural(wait, 'thing')} to look at` }, String(wait)) : null));
}
/** On the Learn side, because that is where ideas wait. */
export function waiting(ctx) {
  const all = ready(ctx.S.data), n = all.length, k = ctx.S.data.loop ? B.waits(ctx.S.data.loop) : { all: 0 };
  return n || k.all ? h('section.card', { class: n ? 'alert' : '' }, h('h2', null, n ? `${word(n)} ${n === 1 ? 'result waits' : 'results wait'} for your yes or no` : 'Your brief is ready'), h('ul.rows', null, all.map((i) => h('li', null, h('button.row', { onclick: () => show(ctx, i.id) }, h('i.sq.need'), h('span.grow', null, h('b', null, i.title), h('small', null, result(i) ?? i.what)), icon('back', 'turn')))),
    k.all ? h('li', null, h('button.row', { 'data-f': 'tobrief', onclick: () => show(ctx, 'brief') }, h('i.sq.run'), h('span.grow', null, h('b', null, 'The brief'), h('small', null, B.line(k))), icon('back', 'turn'))) : null)) : null;
}

/* ---- the frame of the three views ---- */
export function page(ctx) {
  const v = ctx.S.view, l = ctx.S.data.loop, g = ctx.S.data.github;
  if (!l || !g) return h('p.muted', null, ctx.S.fail?.loop ?? ctx.S.fail?.github ?? 'Loading');
  const n = l.ideas.filter(decide).length, other = l.ideas.filter((i) => i.state !== 'ready' && needs(i)).length, k = B.waits(l);
  const line = v === 'roadmap' ? ['Where everything is.', 'Nobody has to keep it up.'] : v === 'github' ? hubLine(g) : !l.aims.length ? ['What are you after?', ''] : n ? [`${word(n)} ${n === 1 ? 'result' : 'results'} came back.`, 'Yes or no?'] : other ? [`${word(other)} ${other === 1 ? 'thing needs' : 'things need'} you.`, ''] : k.all ? ['Your brief is ready.', `${B.line(k)}.`] : B.out(l) ? ['An agent is reading.', ''] : ['Nothing to decide.', l.on ? `The next night is at ${l.hour}:00.` : l.aims.some((a) => a.active) ? 'It works when you press.' : 'Your goals are resting.'];
  return h('div.loop-page', null,
    h('header.loophead', null, h('button.icon', { 'aria-label': 'Back to the Square', onclick: () => ctx.go('learn') }, icon('back')), h('h1.grow', null, line[0], ' ', h('em', { class: v === 'loop' && n ? 'need' : '' }, line[1])),
      h('div.seg', { role: 'group', 'aria-label': 'Which view' }, [['loop', 'Loop'], ['roadmap', 'Roadmap'], ['github', 'GitHub']].map(([k, name]) => h('button', { 'aria-pressed': String(v === k), 'data-f': `v${k}`, onclick: () => ctx.go(k) }, name)))),
    v === 'roadmap' ? roadmap(ctx, g) : v === 'github' ? hub(ctx, g) : loop(ctx, l));
}

/* ---- the ring ---- */
const ring = { c: null, box: null, at: new Map(), last: 0, n: 0 };
/** Every place on the ring, clockwise from the bottom right corner, and where each side begins. */
function cells(w, hh) {
  const nx = Math.max(6, Math.round(w / 25)), ny = Math.max(6, Math.round(hh / 25)), zx = w / nx, zy = hh / ny, a = [];
  for (let i = nx - 1; i > 0; i--) a.push([i, ny - 1]);
  for (let j = ny - 1; j > 0; j--) a.push([0, j]);
  for (let i = 0; i < nx - 1; i++) a.push([i, 0]);
  for (let j = 0; j < ny - 1; j++) a.push([nx - 1, j]);
  return { a: a.map(([i, j]) => [(i + 0.5) * zx, (j + 0.5) * zy]), s: Math.min(zx, zy) * 0.8, from: [0, nx - 1, nx + ny - 2, 2 * nx + ny - 3], len: [nx - 1, ny - 1, nx - 1, ny - 1] };
}
/** Says whether a block is on its way to another place. Then the next picture is wanted soon. */
export function draw(t) {
  const c = ring.c;
  let walks = false;
  if (!c?.isConnected) return walks;
  const r = Math.min(devicePixelRatio || 1, 2), w = c.clientWidth, hh = c.clientHeight, x = c.getContext('2d');
  if (!w || !hh) return walks;
  if (c.width !== Math.round(w * r) || c.height !== Math.round(hh * r)) { c.width = Math.round(w * r); c.height = Math.round(hh * r); }
  x.setTransform(r, 0, 0, r, 0, 0);
  x.clearRect(0, 0, w, hh);
  const g = cells(w, hh), light = document.documentElement.dataset.mode === 'light', glyph = css('--glyph'), head = still() ? -1 : ((t / 9000) % 1) * g.a.length;
  g.a.forEach(([px, py], i) => {
    // A light runs round the way ideas do, with a short tail.
    const behind = head < 0 ? 99 : (head - i + g.a.length) % g.a.length, glow = Math.max(0, 1 - behind / 14);
    x.fillStyle = glow > 0 ? `rgba(${glyph},${0.1 + 0.42 * glow})` : `rgba(${light ? '40,90,160' : '150,195,255'},.09)`;
    x.beginPath();
    x.roundRect(px - g.s / 2, py - g.s / 2, g.s, g.s, g.s * 0.24);
    x.fill();
  });
  // One place at a time, so an idea that was kept is seen walking round the corner.
  if (ring.n !== g.a.length) { ring.at.clear(); ring.n = g.a.length; } // another width has other places
  const step = still() || t - ring.last > 45;
  if (step) ring.last = t;
  const per = [0, 1, 2, 3].map((k) => [...ring.box.querySelectorAll(`[data-side="${k}"]`)]);
  per.forEach((all, k) => {
    // Each block has a place of its own. What does not fit is in the list behind the name of the side, which says how many there are.
    const list = all.slice(0, g.len[k] - 1);
    all.forEach((b, i) => { if (b.hidden !== i >= list.length) b.hidden = !b.hidden; });
    list.forEach((b, i) => {
      const goal = g.from[k] + Math.round((g.len[k] * (list.length - i)) / (list.length + 1)), id = b.dataset.id, was = ring.at.get(id);
      let now = was === undefined || still() ? goal : was;
      if (step && now !== goal) { const ahead = (goal - now + g.a.length) % g.a.length; now = ahead <= g.a.length / 2 ? (now + 1) % g.a.length : (now - 1 + g.a.length) % g.a.length; }
      ring.at.set(id, now);
      walks ||= now !== goal;
      const [px, py] = g.a[now % g.a.length], at = `${px} ${py} ${w} ${hh}`;
      if (b.dataset.at === at) return;
      b.dataset.at = at;
      b.style.setProperty('left', `${(px / w) * 100}%`);
      b.style.setProperty('top', `${(py / hh) * 100}%`);
      b.style.setProperty('--s', `${g.s}px`);
    });
  });
  return walks;
}

/* ---- what stands in the middle ---- */
/** Ideas that are not in the lists on this page, asked for by name. A search can lead to any of them, and no other one is shown in its place. After a Forget each is asked for again, and an answer from before it is dropped. */
const extra = new Map();
let forgot = 0;
function current(ctx, l) {
  if (forgot !== l.forgets) { forgot = l.forgets; extra.clear(); }
  if (awaited && !sel) {
    if (B.out(l)) return {};
    const back = l.looks.find((x) => (awaited.aim ? x.aim === awaited.aim : !x.aim));
    if (back && back.id !== awaited.had) { sel = back.error ? `look:${back.id}` : 'brief'; B.fresh(); }
    awaited = null;
  }
  if (sel === 'brief') return { brief: true };
  if (sel?.startsWith('side:')) return { side: Number(sel.slice(5)) };
  if (sel?.startsWith('look:')) { const look = l.looks.find((x) => `look:${x.id}` === sel); if (look) return { look }; sel = null; }
  if (sel) {
    const id = sel, idea = l.ideas.find((i) => i.id === id) ?? l.ended.find((i) => i.id === id);
    if (idea) return { idea };
    if (!extra.has(id)) {
      const asked = { wait: true }, here = (x) => { if (extra.get(id) === asked) extra.set(id, x); ctx.render(); };
      extra.set(id, asked);
      void api(`idea?id=${encodeURIComponent(id)}`).then((i) => here({ idea: i }), (e) => here({ gone: e.message }));
    }
    return extra.get(id);
  }
  const idea = l.ideas.find(decide) ?? l.ideas.find(needs);
  return idea ? { idea } : B.waits(l).all || B.queued(l).length || l.looks.length || B.kept() ? { brief: true } : ((x) => (x ? { idea: x } : {}))(l.ideas.find((i) => i.stuck));
}
const pick = (ctx, to) => { sel = to; saying = awaited = null; ctx.render(); };
/** Goes to where something landed that was sent round, and says what came of the press. */
export function landed(ctx, r, same, kind = 'build') {
  if (B.asks(r)) B.fresh();
  show(ctx, B.asks(r) ? 'brief' : r.id);
  toast(B.asks(r) ? B.asksFirst(same() && r.why) : B.went(ctx.S.data.loop, kind, r), B.asks(r));
}
/** Where the brief leads. */
const ways = (ctx) => ({ idea: (id) => pick(ctx, id), look: (id) => pick(ctx, `look:${id}`) });
/** What the owner sent an agent out for themselves comes up when it is back, unless they went on to something else. Without a goal it sorts what came in, for all of them. */
async function send(ctx, aim) {
  const had = ctx.S.data.loop.looks.find((x) => (aim ? x.aim === aim : !x.aim))?.id;
  await api(aim ? 'loop/look' : 'loop/sort', aim ? { aim } : {});
  sel = saying = null;
  awaited = { aim, had };
  await ctx.load('loop');
}
function loop(ctx, l) {
  const all = l.ideas, wait = all.filter(decide), other = all.filter((i) => i.state !== 'ready' && needs(i)), new_ = !l.aims.length && !all.length && !sel, cur = new_ ? {} : current(ctx, l), know = B.waits(l), q = B.queued(l).length;
  const by = [0, 1, 2, 3].map((k) => all.filter((i) => SIDE[i.state] === k).sort((a, b) => !!needs(b) - !!needs(a) || a.created_at - b.created_at));
  const canvas = h('canvas', { 'aria-hidden': 'true' }), box = h('div.ring', null, canvas,
    by.map((list, k) => list.slice(0, 40).map((i) => h('button.blk', { 'data-side': k, 'data-id': i.id, 'data-f': `blk${i.id}`, class: needs(i) ? 'need' : LIGHT[i.state], 'aria-pressed': String(cur.idea?.id === i.id), title: i.title, 'aria-label': `${SIDES[k][0]}: ${i.title}`, tabindex: '-1', onclick: () => pick(ctx, i.id) }))),
    h('div.ringmid', { 'aria-hidden': 'true' }, wait.length + other.length ? [h('b', null, String(wait.length + other.length)), h('span', null, wait.length ? 'for you to decide' : other.length === 1 ? 'needs you' : 'need you')] : know.all ? [h('b', null, String(know.all)), h('span', null, 'in the brief')] : h('span', null, 'Nothing waits for you')));
  ring.c = canvas;
  ring.box = box;
  // The same places as a row of names. Each opens everything on that side.
  const stages = h('nav.stages', { 'aria-label': 'Where ideas are' }, by.map((list, k) => h(`button.rl.r${k}`, { 'aria-pressed': String(sel === `side:${k}`), 'data-f': `side:${k}`, onclick: () => pick(ctx, sel === `side:${k}` ? null : `side:${k}`) }, h('b', null, SIDES[k][0]), h('span', null, String(list.length)))));
  const tabs = [wait.length && [`${wait.length} to decide`, wait[0].id, !!cur.idea && decide(cur.idea), 1], other.length && [`${other.length} ${other.length === 1 ? 'needs' : 'need'} you`, other[0].id, !!cur.idea && other.includes(cur.idea), 1], (know.all || q || l.looks.length) && [know.all ? `${know.all} in the brief` : 'The brief', 'brief', !!cur.brief, 0]].filter(Boolean);
  return h('div.split.loopsplit', null,
    h('div.loopbox', { class: all.length ? '' : 'bare' }, box, stages, h('div.core', null, h('div.corein', null,
      tabs.some((x) => !x[2]) && h('div.ways', { role: 'group', 'aria-label': 'What is new' }, tabs.map(([text, to, on, hot]) => h('button', { 'aria-pressed': String(on), class: hot ? 'hot' : '', 'data-f': `way${text.replace(/\d/g, '')}`, onclick: () => pick(ctx, to) }, text))),
      new_ ? first(ctx) : cur.wait ? h('p.muted', null, 'Loading') : cur.gone ? h('div.firsts', null, h('h2', null, 'That one is gone'), h('p', null, cur.gone), btn('Back', () => pick(ctx, null))) : cur.side !== undefined ? sideList(ctx, cur.side, by[cur.side]) : cur.idea ? card(ctx, l, cur.idea, wait) : cur.look ? oneLook(ctx, l, cur.look) : cur.brief ? B.brief(ctx, l, ways(ctx)) : quiet(ctx, l)))),
    h('aside', null, dropbox(ctx, l),
      h('header.sec', null, h('h3', null, 'What I am after'), btn('Add', () => kindDialog(ctx), { icon: 'plus', quiet: true, f: 'addaim' })),
      l.aims.length ? h('ul.rows.aims', null, l.aims.map((a) => goal(ctx, l, a))) : h('p.muted', null, 'One goal is enough to begin.'),
      l.on || l.aims.length || all.length ? h('div.nightly', null, toggle('Every night', l.on, press(async (on) => { ctx.S.me.settings = await api('settings/set', { patch: { loop: on } }); await ctx.load('loop', 'settings'); }), l.on ? `At ${l.hour}:00 ${night(l)}. ${l.left} of ${plural(l.cap, 'helper')} left today` : `Tests what you queued, sorts what is new, and looks around for one goal. ${l.left} of ${plural(l.cap, 'helper')} left today`)) : null),
    l.ended.length ? h('section.ended', null, h('header.sec', null, h('h3', null, 'Been round, or put aside'), l.laps.n ? h('small', null, `${plural(l.laps.n, 'idea')} went all the way. ${l.laps.worth} helped`) : null), h('ul.rows', null, l.ended.map((i) => row(ctx, i))), l.endedTotal > l.ended.length && btn(`Show more. ${plural(l.endedTotal - l.ended.length, 'older one', 'older ones')}`, () => { older += 60; void ctx.load('loop'); }, { quiet: true, f: 'moreended' })) : null);
}
function sideList(ctx, k, list) {
  return h('div.sidelist', null, h('header', null, h('span.grow', null, h('h2', null, SIDES[k][0]), h('small', null, SIDES[k][2])), h('button.icon', { 'aria-label': 'Close the list', 'data-f': 'sideclose', onclick: () => pick(ctx, null) }, icon('close'))),
    list.length ? h('ul.rows', null, list.map((i) => h('li', null, h('button.row', { 'data-f': `sl${i.id}`, onclick: () => pick(ctx, i.id) }, h('i.sq', { class: needs(i) ? 'need' : LIGHT[i.state] }), h('span.grow', null, h('b', null, i.title), h('small', { class: needs(i) ? 'warn' : '' }, stands(i))), icon('back', 'turn'))))) : h('p.muted', null, 'Nothing here right now.'));
}
const FIRST = [['build', 'gear', 'Make a project better', 'Finds what others learned, tests it in a copy, counts before and after'], ['reach', 'flag', 'Reach more people', 'Finds what works for accounts like yours, and writes the post or the short video it suggests'], ['saved', 'link', 'Use what I bookmark', 'Reads what you paste in or your bot brings, and says what it means for you']];
const three = (go) => h('div.three', null, FIRST.map(([k, i, a, b]) => h('button', { type: 'button', onclick: () => go(k), 'data-f': `first${k}` }, icon(i), h('b', null, a), h('small', null, b))));
function first(ctx) {
  return h('div.firsts', null, h('p', null, 'An agent reads and says what is worth a test. What you approve is tested in a copy of your project, and you see before and after: yes or no.'), three((k) => aimDialog(ctx, null, k)), h('p.muted', null, 'Or just paste a post or a link, and have it read.'));
}
const focusPaste = () => document.querySelector('[data-keep="lp:in"]')?.focus();
const lookNow = (ctx, aim) => press(() => send(ctx, aim), 'An agent is on it. This takes a few minutes.');
/** One that only reads what is brought in has nowhere to look around. For it, and for all the others, what came in is sorted. */
const goNow = (ctx, a) => lookNow(ctx, a.kind === 'saved' ? null : a.id);
function quiet(ctx, l) {
  const at = B.out(l), awake = l.aims.filter((a) => a.active), can = l.fresh ? { kind: 'saved' } : awake.find((a) => a.kind !== 'saved');
  return h('div.firsts', null, h('h2', null, at ? (l.sorting ? 'An agent is sorting what came in' : 'An agent is looking around') : can ? 'Ready when you are' : awake.length ? 'Paste something in' : 'Your goals are resting'), at ? h('div.typing', null, h('i'), h('i'), h('i')) : null,
    h('p', null, at ? `${l.sorting ? 'For all your goals at once' : `For “${at.title}”`}. ${(l.sorting ? awake.some((a) => a.auto) : at.auto) ? 'What it finds comes to the brief. Where you said it may go ahead, the best of it is tested right away.' : 'What it finds comes to the brief, and nothing is tested before you say so.'}` : can ? (l.fresh ? `${plural(l.fresh, 'thing')} ${l.fresh === 1 ? 'waits' : 'wait'} to be sorted.` : 'Nothing was looked for yet.') : awake.length ? 'A post, a link, or a whole list of them. An agent sorts it and says what is worth a test, worth saving, or worth a post.' : 'Wake one up on the right, or add another.'),
    at ? at.helper && h('a.textlink', { href: at.helper }, 'Watch it') : can ? btn(l.fresh ? 'Sort it now' : 'Look now', goNow(ctx, can), { main: true, icon: 'search', f: 'look' }) : awake.length ? btn('Paste something', focusPaste, { main: true }) : null, B.queue(ctx, l, ways(ctx)));
}

/* ---- what one sort or one look brought ---- */
function oneLook(ctx, l, x) {
  const a = l.aims.find((y) => y.id === x.aim), at = l.looks.indexOf(x), again = x.aim ? a?.active && a : l.fresh ? { kind: 'saved' } : null, more = x.made.filter((i) => !x.findings.some((f) => f.idea === i.id));
  return h('article.brief', null,
    h('header', null, icon('search'), h('span.grow', null, `${x.aim ? 'Looked around' : 'Sorted'}${x.night ? ' in the night' : ''}, ${ago(x.at)}`, h('small', null, x.aim ? `For: ${x.goal}` : 'For all your goals')), l.looks.length > 1 && h('span.steps-nav', null, h('button.icon', { 'aria-label': 'The one before', disabled: at >= l.looks.length - 1, 'data-f': 'lookprev', onclick: () => pick(ctx, `look:${l.looks[at + 1].id}`) }, icon('back')), h('button.icon', { 'aria-label': 'The one after', disabled: at <= 0, 'data-f': 'looknext', onclick: () => pick(ctx, `look:${l.looks[at - 1].id}`) }, icon('back', 'turn')))),
    x.error ? [h('h2', null, x.aim ? 'This look did not work' : 'This sort did not work'), h('p', null, x.error), h('div.acts', null, again && btn(x.aim ? 'Look again' : 'Sort it again', goNow(ctx, again), { main: true, disabled: !!B.out(l), f: 'again' }), a?.helper && at === l.looks.findIndex((y) => y.aim === x.aim) && h('a.btn.quiet', { href: a.helper }, 'See it in T3 Code', icon('out')))]
      : [h('h2', null, B.led(x)), h('p.muted', null, x.read ? `Read ${plural(x.read, 'thing')} that ${x.read === 1 ? 'was' : 'were'} brought in. ` : '', x.note, x.skipped ? ` ${x.skipped}` : ''),
        more.length ? h('ul.rows', null, more.map((i) => h('li', null, h('button.row', { 'data-f': `km${i.id}`, onclick: () => pick(ctx, i.id) }, h('i.sq', { class: LIGHT[i.state] ?? 'off' }), h('span.grow', null, h('b', null, i.title), h('small', null, { found: 'In the brief', queued: 'In the queue', trying: B.find(l, i.id)?.stuck ? STUCK : 'An agent is on it', ready: 'Yes or no?', building: 'You said yes', shipped: 'Out', told: 'Out', done: 'Been round', no: 'Turned down', later: 'Not now' }[i.state])), icon('back', 'turn'))))) : null,
        x.findings.some((f) => !f.gone) ? h('ol.knows', null, x.findings.filter((f) => !f.gone).map((f) => h('li', null, h('b', null, f.says), f.means && h('p', null, f.means), B.quoted(f), h('div.acts', null, f.idea ? btn('See the idea', () => pick(ctx, f.idea), { quiet: true, f: `ki${f.idea}` }) : f.fact ? chip('In TensorBank', 'ok') : h('small.muted', null, f.said ? 'You skipped it' : 'It waits in the brief'))))) : null]);
}

/* ---- one idea ---- */
const WHY = ['Too big', 'Not for me', 'We have that', 'I do not believe it'];
/** Who an idea came from first, for saying where the next look goes. */
const origin = (i) => i.evidence.map((e) => e.source).find((x) => x && x !== 'You' && x !== 'No link');
function card(ctx, l, i, wait) {
  const at = wait.findIndex((x) => x.id === i.id), t = i.trial ?? {}, from = origin(i), aim = l.aims.find((a) => a.id === i.aim);
  // After a decision the next one that waits comes up. After anything else this one stays where the owner is looking.
  const act = (verb, body = {}) => async () => { const r = await api(`loop/${verb}`, { id: i.id, seen: i.seen, ...body }).catch((e) => { extra.delete(i.id); sel = i.id; void ctx.load('loop'); throw e; }); B.answered(i.id, r.seen); saying = null; extra.delete(i.id); sel = verb === 'keep' && r.sure !== false ? wait.find((x) => x.id !== i.id)?.id ?? i.id : ['queue', 'unqueue'].includes(verb) || (['later', 'no'].includes(verb) && ['found', 'queued'].includes(i.state)) ? 'brief' : ['later', 'no'].includes(verb) ? null : i.id; await ctx.load('loop', 'github'); return r; };
  const when = { found: `Spotted ${ago(i.created_at)}`, queued: i.kind === 'words' ? 'Waits to be written' : 'In the queue', trying: i.stuck ? STUCK : i.kind === 'words' ? 'Being written now' : 'Being tested now', ready: i.stuck ? STUCK : i.kind === 'words' ? `${FORMAT[i.format ?? 'post'][0]}, already written` : `Tested ${ago(i.tried_at ?? i.created_at)}`, building: i.stuck ? STUCK : i.kind === 'habit' ? 'Your week is running' : i.kind === 'words' ? 'In Share, for you to finish' : 'Being built', shipped: /ago$/.test(ago(i.shipped_at)) ? `Out for ${ago(i.shipped_at).replace(' ago', '')}` : 'Just out', told: 'Out, and counting', done: i.worth === true ? 'It helped' : i.worth === false ? 'It did not help' : 'Been all the way round', no: t.worked === 'no' ? 'Tested. It did not help' : i.again?.said === 'not' ? `${i.again.counted ? 'Counted again. ' : ''}It did not hold up` : t.stopped ? 'You stopped it' : 'You said no', later: 'Not now' }[i.state];
  // An undo takes back this very press: it names the version that came back with it.
  const undo = (r) => ['Undo', press(async () => { try { B.answered(i.id, (await api('loop/back', { id: i.id, seen: r.seen })).seen); sel = i.id; saying = null; } finally { extra.delete(i.id); await ctx.load('loop'); } })];
  const no = (why) => press(async () => { const r = await act('no', { why })(); toast(why ? 'Gone. The next sort knows why.' : 'Gone.', false, undo(r)); });
  const stop = (why, said) => press(async () => { const r = await act('stop', { why })(); toast(said, false, undo(r)); });
  /** Says what came of it: begun, in the queue, or held back. */
  const goes = (r) => toast(B.went(ctx.S.data.loop, i.kind, r, i.id)), start_ = (verb) => press(async () => goes(await act(verb)()));
  const again = press(async () => { const same = B.since(ctx), r = await act('again')(); if (!B.asks(r)) return goes(r); B.fresh(); pick(ctx, 'brief'); toast(B.asksFirst(same() && r.why), true); });
  const cancel = (to) => btn('Cancel', () => { saying = null; ctx.render(); }, { quiet: true, f: 'nocancel', next: `${to}${i.id}` });
  // It says that TensorBank has it only if it does.
  const verdict = (worth) => press(async () => { await act('end', { worth })(); const x = await api(`idea?id=${encodeURIComponent(i.id)}`); toast([x.owed ?? 'Noted in TensorBank.', from && aim && `What ${from} says counts for ${worth ? 'more' : 'less'} now.`].filter(Boolean).join(' ')); });
  const bad = i.failed, measured = i.kind === 'build' && typeof t.before === 'number' && (i.again?.said !== 'not' || (bad && typeof i.again.before === 'number')), habit_ = i.kind === 'habit', script = i.piece && !['post', undefined].includes(i.piece.kind) && i.piece.script;
  const picture = measured && (bad || ['shipped', 'told', 'done'].includes(i.state)) && btn('Make a before-and-after picture', press(async () => { const r = await api('loop/picture', { id: i.id }); ctx.openPiece(r.id); }, 'It is in Share. You post it, or you do not.'), { quiet: true, icon: 'graphic', f: 'picture' });
  const other = btn('Something else', () => B.placeDialog(ctx, l, { key: i.id, cat: i.kind === 'words' ? 'post' : 'test', i }, () => { sel = 'brief'; ctx.render(); }), { quiet: true, f: `ot${i.id}`, title: 'Another goal, a post instead of a test, or TensorBank' });
  const asks = i.worth === null && (i.state === 'done' || needs(i) === HELPED), post = (main) => (i.kind !== 'build' ? null : i.piece?.status === 'making' ? h('small.muted', null, 'An agent is writing the post.') : i.piece ? btn('Open the post', () => ctx.openPiece(i.piece.id), { main }) : !i.tell ? null : i.tell.no ? h('small.muted', null, i.tell.no) : btn(bad ? 'Tell people what you learned' : 'Tell people', press(act('tell'), 'An agent writes it from what really happened. It lands in Share.'), { main, icon: 'post', f: 'tell' }));
  return h('article.idea', { class: needs(i) ? 'need' : LIGHT[i.state] ?? '', 'data-row': `card:${i.id}`, 'data-ask': !!needs(i) || ['found', 'queued'].includes(i.state) },
    h('header', null, icon(i.format ? FORMAT[i.format][1] : KIND[i.kind]), h('span.grow', null, when, i.goal && h('small', null, `For: ${i.goal}`)), at >= 0 && wait.length > 1 && h('span.steps-nav', null, h('button.icon', { 'aria-label': 'The one before', 'data-f': 'prev', onclick: () => pick(ctx, wait[(at - 1 + wait.length) % wait.length].id) }, icon('back')), h('small', null, `${at + 1} of ${wait.length}`), h('button.icon', { 'aria-label': 'The next one', 'data-f': 'next', onclick: () => pick(ctx, wait[(at + 1) % wait.length].id) }, icon('back', 'turn')))),
    h('h2', null, i.title), h('p', null, t.summary && i.kind === 'build' ? t.summary : i.what),
    script ? h('div.script', { 'data-scroll': `sc${i.id}` }, script) : i.piece?.text ? h('div.tweet', null, h('span.face'), h('div.grow', null, h('p.t', null, i.piece.text))) : null,
    i.piece?.unsourced && i.state === 'ready' ? h('small.warn', null, 'It has a number to check. Share shows which.') : null,
    bars(t), i.kind === 'habit' && t.until ? habit(t) : null,
    i.tries?.length ? h('div.tries', null, i.tries.toReversed().map((x) => h('small.muted', null, tried(x)))) : null,
    (t.error || t.note || (i.state === 'queued' && i.holds)) && h('p.note', null, t.error ?? t.note ?? i.holds),
    i.state === 'found' && !i.shown && h('p.note', null, 'The words this rests on could not be found where it says they are. So it is not recommended.'),
    i.state === 'ready' && i.elsewhere ? h('p.note', null, h('b', null, 'T3 Code has another project in that place now. '), 'So what was tested here cannot be finished there. Test it again where it belongs, or put it away.') : null,
    // The place kept its name in T3 Code, and leads to another project. A press here is for that one, so it is named before it.
    ['found', 'queued'].includes(i.state) && i.elsewhere ? h('p.note', null, i.state === 'found' && h('b', null, 'T3 Code has another project in that place now. '), `It would be tested in ${i.shelf?.name ?? 'the one that is there'}.`) : null,
    // What holds it names one of these already.
    B.settledNear(i.before, i.id, i.state === 'queued' ? t.error ?? t.note ?? i.holds : ''),
    i.kind === 'build' && ['building', 'shipped'].includes(i.state) || (i.kind === 'build' && i.again) ? progress(ctx, l, i) : null,
    i.untold && h('p.note', null, h('b', null, 'No post yet: '), i.untold),
    ['shipped', 'told', 'done'].includes(i.state) ? outcome(i) : null,
    h('details.why', { 'data-f': `why:${i.id}`, open: i.state === 'ready' && !measured && !i.piece }, h('summary', null, 'Why, and where it comes from'), h('p', null, i.why), h('p.muted', null, `Expected: ${i.hopes}`), i.evidence.map(B.quoted),
      i.state !== 'found' && t.how && h('p.muted', null, `How it was counted: ${t.how}`), t.risk && h('p.muted', null, `Not sure about: ${t.risk}`), i.said && h('p.muted', null, i.said === 'You did not get to it' ? 'It waited two weeks without an answer.' : `${B.hand(i) ?? 'You'} said: ${i.said}`)), i.owed ? h('p.note', null, i.owed) : i.fact ? h('div', null, chip(i.fact.settled ? 'In TensorBank' : 'In TensorBank, not confirmed', i.fact.settled ? 'ok' : '')) : null,
    ['found', 'queued'].includes(i.state) && i.kind === 'words' && t.error ? field('One real thing you did', h('textarea', { keep: `ab:${i.id}`, rows: 3, maxLength: 6000, placeholder: 'This week I removed seven fields from our form.' }), 'It is written from that, and from nothing else') : null,
    h('footer', null, saying === i.id ? [h('span.muted', null, 'Why not?'), WHY.map((w) => btn(w, no(w), { f: `no${w}` })), btn('Just no', no(''), { quiet: true, f: 'nojust' }), cancel('no')]
      : saying === `stop:${i.id}` ? [btn('It did not hold up', stop('did not hold up', from && aim ? `Noted. That counts against ${from}.` : 'Noted'), { f: 'stopnot' }), btn('Not needed any more', stop('Not needed any more', i.task || !i.stuck ? 'Stopped here. The task in T3 Code is still there.' : 'Stopped here. If T3 Code began it after all, stop it there too.'), { f: 'stopno' }), cancel('stop')]
      : i.state === 'ready' && i.stuck ? [h('small.warn.whole', null, i.stuck), btn('Keep it', press(async () => toast(kept(await act('keep')()))), { icon: 'check', f: `keep${i.id}` }), h('small.muted', null, 'Pressed once more, it asks for the same task and never for a second one.')]
      : i.state === 'ready' ? [i.elsewhere ? btn('Test it again in...', () => whereDialog(ctx, i, 'again'), { main: true, f: `where${i.id}` }) : btn({ build: 'Keep it', words: 'Use it' }[i.kind], press(async () => { const r = await act('keep')(); toast(i.kind === 'words' ? 'It is in Share. Change what you like.' : kept(r)); if (i.kind === 'words') ctx.openPiece(i.piece.id); }), { main: true, icon: 'check', f: `keep${i.id}` }), btn('Not now', press(async () => { const r = await act('later')(); toast('It waits in the list below.', false, undo(r)); }), { f: `later${i.id}` }), btn('No', () => { saying = i.id; ctx.render(); }, { f: `no${i.id}` }), i.kind === 'build' && !i.elsewhere && btn('Keep it, but', () => keepDialog(ctx, i, act), { quiet: true, f: `but${i.id}` }), i.work && h('a.btn.quiet', { href: i.work }, 'See the work', icon('out'))]
      : i.state === 'found' && habit_ ? [btn('Start my week', press(act('keep'), 'Seven days from now you see what moved.'), { main: true, icon: 'check', f: `keep${i.id}` }), btn('Not now', press(act('later')), { f: `later${i.id}` }), btn('No', () => { saying = i.id; ctx.render(); }, { f: `no${i.id}` })]
      : i.state === 'found' && i.kind === 'words' ? [btn('Draft it', press(async () => { const k = `ab:${i.id}`, was = snap([k]), about = typed(k).trim(); const r = await (about ? act('try', { about }) : act('queue'))(); sel = i.id; was.forget(); ctx.render(); goes(r); }), { main: true, f: `try${i.id}` }), btn('No', () => { saying = i.id; ctx.render(); }, { f: `no${i.id}` }), other]
      : i.state === 'found' ? [btn('Queue it', i.place ? start_('queue') : () => whereDialog(ctx, i), { main: true, f: `queue${i.id}` }), btn(t.error ? 'Test it again now' : 'Test it now', i.place ? start_('try') : () => whereDialog(ctx, i), { f: `try${i.id}` }), btn('No', () => { saying = i.id; ctx.render(); }, { f: `no${i.id}` }), other]
      : i.state === 'queued' ? [B.heldBy(l, i) && btn('Approve it anyway', start_('queue'), { f: `aa${i.id}` }), btn(i.kind === 'words' ? 'Write it now' : 'Test it now', press(async () => { const k = `ab:${i.id}`, was = snap([k]); const r = await act('try', { about: typed(k).trim() || undefined })(); was.forget(); goes(r); }), { main: true, f: `try${i.id}` }), btn('Take it out', press(act('unqueue')), { f: `uq${i.id}` }), btn('No', () => { saying = i.id; ctx.render(); }, { quiet: true, f: `no${i.id}` })]
      : i.state === 'trying' ? [i.stuck ? h('small.warn.grow', null, i.stuck) : [h('div.typing', null, h('i'), h('i'), h('i')), h('small.muted.grow', null, i.kind === 'words' ? 'An agent is writing it from your real work.' : 'An agent builds the smallest version in its own copy, and counts before and after.')], i.work && h('a.btn.quiet', { href: i.work }, 'Watch it', icon('out'))]
      : i.state === 'building' ? [i.kind === 'words' ? btn('Open it in Share', () => ctx.openPiece(i.piece.id), { main: true }) : i.kind === 'build' && !(i.stuck && !i.task) ? [btn('It is out', press(act('shipped')), { f: `out${i.id}` }), (!i.pr || i.pr.state === 'closed') && btn('Link a pull request', () => linkDialog(ctx, l, i, act), { quiet: true, f: `link${i.id}` })] : null, i.kind !== 'words' && btn('Stop it', () => { saying = `stop:${i.id}`; ctx.render(); }, { quiet: true, f: `stop${i.id}` })]
      : ['shipped', 'told', 'done'].includes(i.state) ? [i.worth === null && !asks && h('small.muted.whole', null, `You are asked whether it helped on ${day(i.asks)}.`), asks && [h('b', null, HELPED), btn('Yes', verdict(true), { f: 'worthy' }), btn('No', verdict(false), { f: 'worthn' })], post(i.state === 'shipped' && !asks), picture, i.state === 'shipped' && !i.piece && !asks && btn('No need', press(act('quiet')), { quiet: true })]
      : i.state === 'later' || i.state === 'no' ? [btn(t.worked === 'no' ? 'Try it again' : 'Bring it back', t.worked === 'no' ? (i.elsewhere ? () => whereDialog(ctx, i, 'again') : again) : press(act('back')), { f: `back${i.id}` }), bad && post(false), bad && picture, i.state === 'later' && btn('No', () => { saying = i.id; ctx.render(); }, { quiet: true, f: `no${i.id}` })] : null),
    decide(i) && i.kind === 'build' && !i.elsewhere ? h('small.muted', null, 'Counted by the agent that made it. Keep it, and a second agent counts again and finishes it, as a normal task in T3 Code outside your helper limit. Nothing is pushed or published without you.') : null);
}
/** Before and after, on one scale from zero. Both numbers are written out, so the bars are only for the eye. */
function bars(t) {
  if (typeof t.before !== 'number' || typeof t.after !== 'number' || !t.unit) return null;
  const top = Math.max(t.before, t.after, 0) || 1, [a, b] = pair(t.before, t.after), one = (name, v, said, cls) => h('div', null, h('span', null, name), h('div.ba', null, h('i', { class: cls, vars: { width: `${v > 0 ? Math.max(1.5, (v / top) * 100) : 0}%` } })), h('b', null, said));
  return h('div.bars', { role: 'img', 'aria-label': `Before ${a}, now ${b} ${t.unit}` }, one('Before', t.before, a, 'was'), one('Now', t.after, b, 'now'), h('small', null, `${t.unit}. ${t.better === 'lower' ? 'Lower' : 'Higher'} is better`, t.yours ? `. Counted another way than yours, which ${t.yours === 'moved' ? 'got better too' : 'did not move'}` : ''));
}
const COUNT = { followers: 'followers', verified_followers: 'verified followers', home_views: 'home views', subscribers: 'subscribers' };
function habit(t) {
  const left = Math.ceil((t.until - Date.now()) / DAY), done = Math.max(0, Math.min(7, 7 - left)), n = COUNT[t.counted];
  return h('div.week', { role: 'img', 'aria-label': `Day ${done} of 7` }, Array.from({ length: 7 }, (_, i) => h('i', { class: i < done ? 'on' : '' })), h('small', null, left > 0 ? `${plural(left, 'day')} to go${n && t.before !== null ? `. You began at ${nf(t.before)} ${n}` : ''}` : !n ? 'Your week is over' : t.before === null || t.after === null ? `Your week is over. Nobody counted your ${n} at both ends` : ((x, y) => `From ${x} to ${y} ${n}`)(...pair(t.before, t.after))));
}
const CHECKS = { passed: ['Checks passed', 'ok'], failed: ['Checks failed', 'need'], running: ['Checks running', ''] };
const checks = (c) => (CHECKS[c] ? chip(...CHECKS[c]) : null);
/** What the owner can see of the building: the task, what the second agent counted, and the pull request. */
function progress(ctx, l, i) {
  const a = i.again, two = (x) => (typeof x?.before === 'number' && typeof x.after === 'number' ? pair(x.before, x.after) : null), n = two(a), first = n && two(i.trial), open = i.state === 'building';
  return h('ul.rows.prog', null,
    i.stuck && open && h('li.said', null, h('i.sq.need'), h('span.grow', null, h('b', null, i.stuck))),
    i.task && open && h('li', null, h('button.row', { onclick: () => ctx.openTask(i.task.machine, i.task.thread_id) }, h('i.sq', { class: i.task.waiting ? 'need' : idle(i.task) ? 'done' : 'run' }), h('span.grow', null, h('b', null, i.task.waiting ? 'The agent asks you something' : idle(i.task) ? 'The agent is finished' : 'An agent is building it'), h('small', null, i.task.title)), icon('back', 'turn'))),
    a && h('li.said', null, h('i.sq', { class: a.said === 'held' ? 'done' : a.said === 'not' ? 'need' : 'off' }), h('span.grow', null, h('b', null, a.said === 'unknown' ? 'A second agent could not check it' : `A second agent ${a.counted ? 'counted too: it' : 'says it'} ${a.said === 'held' ? 'holds up' : 'does not hold up'}${a.counted ? '' : ', without a number'}`), n && h('small', null, `From ${n[0]} to ${n[1]}${first ? `. The first agent: from ${first[0]} to ${first[1]}` : ''}`))),
    i.pr ? h('li.said', null, h('i.sq', { class: i.pr.merged_at ? 'done' : i.pr.checks === 'failed' ? 'need' : i.pr.state === 'closed' ? 'off' : 'run' }), h('span.grow', null, h('b', null, `Pull request #${i.pr.n}${i.pr.merged_at ? ', merged' : i.pr.state === 'closed' ? ', closed without merging' : ''}`), h('small', null, i.pr.repo)), !i.pr.merged_at && checks(i.pr.checks), out(i.pr.url, 'Open'))
      : open && i.repo && !l.repos.includes(i.repo) ? h('li.said', null, h('i.sq.off'), h('span.grow', null, h('b', null, 'Nobody here can see when it is merged'), h('small', null, i.repo)), btn('Follow it', press(async () => { await api('github/add', { repo: i.repo }); await ctx.load('github', 'loop'); }, 'It is read every hour'), { f: `fo${i.id}` }))
      : open ? h('li.said', null, h('i.sq.off'), h('span.grow', null, h('b', null, 'No pull request yet'), h('small', null, i.repo ? 'It moves on by itself when that is merged' : 'This project has no repository here. Say so yourself when it is out'))) : null);
}
function outcome(i) {
  const s = i.stars, l = [i.pr?.merged_at && i.state !== 'shipped' && !i.again && ['Merged', `#${i.pr.n}`], i.piece?.views !== null && i.piece?.views !== undefined && [nf(i.piece.views), 'views of the post'], s && s.after !== null && s.before !== null && [nf(s.after), `stars in the week after, ${nf(s.before)} in the week before`]].filter(Boolean);
  if (i.kind === 'habit') return null;
  return h('div.outs', null, l.length ? l.map(([a, b]) => h('div', null, h('b', null, a), h('small', null, b))) : h('p.muted', null, i.piece && i.piece.status !== 'posted' ? 'The post waits in Share.' : 'No numbers from outside yet.'), s && s.after !== null && s.before !== null && h('small.muted.whole', null, 'After it, which is not always because of it.'));
}
function row(ctx, i) {
  return h('li', null, h('button.row', { 'data-f': `end${i.id}`, onclick: () => { pick(ctx, i.id); scrollTo({ top: 0, behavior: still() ? 'auto' : 'smooth' }); } }, h('i.sq', { class: i.state === 'done' ? 'done' : 'off' }), h('span.grow', null, h('b', null, i.title), h('small', null, i.state === 'done' ? [i.worth === null ? 'Been round' : i.worth ? 'It helped' : 'It did not help', result(i)].filter(Boolean).join('. ') : i.state === 'later' ? (i.said ?? 'Not now') : i.trial?.worked === 'no' ? `Tested, and did not help. ${result(i) ?? ''}` : i.again?.said === 'not' ? (i.again.counted ? 'Counted again, and it did not hold up' : 'A second agent says it did not hold up') : `${i.trial?.stopped ? 'You stopped it' : 'You said no'}${i.said ? `: ${i.said}` : ''}`)), h('small', null, ago(i.done_at ?? i.decided_at ?? i.created_at))));
}
/** What a yes to something tested came to. */
const kept = (r) => (r.sure === false ? B.UNSURE : 'An agent counts again, then finishes it.');
function keepDialog(ctx, i, act) {
  const k = `kp:${i.id}`;
  open((close) => h('form.pad', { onsubmit: press(async () => { const was = snap([k]); const r = await act('keep', { note: typed(k) })(); sent(was, close); toast(kept(r)); }) }, h('h2', null, `Keep “${i.title}”, but`), h('textarea', { keep: k, rows: 4, required: true, 'aria-label': 'What to do differently', placeholder: 'Leave the old way in the menu for people who want it.' }), h('small.muted', null, 'This goes to the agent in your name.'), h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Keep it like that'), btn('Cancel', close, { quiet: true }))), { label: 'Keep it, but' });
}
function linkDialog(ctx, l, i, act) {
  const k = `pr:${i.id}`, prs = (ctx.S.data.github?.repos ?? []).filter((r) => !i.repo || r.id === i.repo).flatMap((r) => r.prs.map((p) => ({ ...p, repo: r.id })));
  open((close) => h('form.pad', { onsubmit: press(async () => { const was = snap([k]); await act('link', { pr: typed(k) })(); sent(was, close); }, 'Linked. It moves on when that is merged.') }, h('h2', null, 'Which pull request is it?'),
    prs.length ? h('ul.rows', null, prs.slice(0, 8).map((p) => h('li', null, h('button.row', { type: 'button', 'data-f': `lk${p.repo}${p.n}`, onclick: press(async () => { await act('link', { pr: `https://github.com/${p.repo}/pull/${p.n}` })(); forget(k); close(); }, 'Linked. It moves on when that is merged.') }, h('span.grow', null, h('b', null, p.title), h('small', null, `${p.repo} #${p.n}`)))))) : null,
    field(prs.length ? 'Or paste its link' : 'Its link', h('input', { keep: k, placeholder: 'https://github.com/owner/name/pull/12', required: true, maxLength: 300 })), h('div.acts', null, h('button.btn', { class: prs.length ? '' : 'main', type: 'submit' }, 'Link it'), btn('Cancel', close, { quiet: true }))), { label: 'Link a pull request' });
}
/** Says where an idea is tested, when it has no place or its place is another project now. */
function whereDialog(ctx, i, verb = 'try') {
  const ps = ctx.S.data.loop.projects;
  if (!ps.length) return toast('Connect T3 Code and open a project in it first.', true);
  open((close) => h('div.pad', null, h('h2', null, 'Where should it be tested?'), verb === 'again' ? h('small.muted', null, 'It begins from the start there. What was counted before stays on the card.') : null, field('Project', places('lp:w', ps)), h('div.acts', null, btn('Test it now', press(async () => {
      const same = B.since(ctx), p = chosen('lp:w', ps, true);
      let r;
      try { r = await api(`loop/${verb}`, { id: i.id, seen: i.seen, machine: p.machine, t3Project: p.id }); } finally { extra.delete(i.id); close(); await ctx.load('loop'); }
      B.answered(i.id, r.seen);
      landed(ctx, { ...r, id: i.id }, same, i.kind);
    }), { main: true }), btn('Cancel', close, { quiet: true }))), { label: 'Where to test it' });
}

/* ---- what is brought in ---- */
const HIDES = 'X hides posts from agents. So paste the words too, not only the link.';
/** What stands in a box as it is pressed. Something may have to be made before it can be sent. */
const boxed = (key) => { const text = typed(key); if (!text.trim()) throw new Error('Paste something first.'); return { text, was: snap([key]) }; };
/** Keeps what was pasted, and has it sorted right away if that was asked. Everything it needs for that is made on the way. */
async function take(ctx, { text, was }, aim, read, one = false) {
  const l = ctx.S.data.loop;
  if (read && !l.aims.length) await api('loop/aim', { kind: 'saved', title: PRESET.saved[0], look: '' });
  const r = await api('loop/bring', { text, aim: aim || undefined, one }), all = was.forget(), bare = r.bare === r.added + r.here;
  await ctx.load('loop');
  // Only links that nobody but the owner can open: reading them now would come back with nothing.
  if (r.bare && (bare || !read)) { const f = ctx.S.data.loop.finds.find(wordless); if (f && r.bare === 1) wordsDialog(ctx, f, read); else toast(HIDES, true); return all; }
  if (read) await send(ctx, null);
  toast(read ? 'An agent sorts it now. This takes a few minutes.' : r.added ? `${r.added === 1 ? 'Kept' : `Kept ${r.added}`}${r.here ? `. ${plural(r.here, 'was', 'were')} here already` : l.on ? '. It is sorted tonight' : '. Press Sort now when you like'}` : r.lost ? 'You asked to forget those words, so they are not kept here.' : 'That was here already.');
  return all;
}
const wordless = (f) => f.source === 'x' && !f.text;
function wordsDialog(ctx, f, read = false) {
  const k = `fw:${f.id}`;
  open((close) => h('form.pad', { onsubmit: press(async () => { const was = snap([k]); await api('loop/fill', { id: f.id, text: typed(k) }); if (read) await send(ctx, null); else await ctx.load('loop'); sent(was, close); }, read ? 'An agent sorts it now. This takes a few minutes.' : 'Kept. The next sort reads it.') },
    h('h2', null, 'What does it say?'), h('p.muted', null, 'X hides posts from agents. Open it, copy the words, and paste them here.'), h('div', null, out(f.url, 'Open the post', '')), h('textarea', { keep: k, rows: 5, required: true, maxLength: 6000, 'aria-label': 'What it says' }),
    h('div.acts', null, h('button.btn.main', { type: 'submit' }, read ? 'Sort it now' : 'Keep the words'), btn('Later', close, { quiet: true }))), { label: 'What does it say' });
}
function pasteDialog(ctx) {
  const go = (read, close) => press(async () => {
    const it = boxed('lp:paste'), to = ctx.S.data.loop.aims.find((a) => a.kind === 'saved')?.id ?? (await api('loop/aim', { kind: 'saved', title: PRESET.saved[0], look: '' })).id;
    if (await take(ctx, it, to, read)) close();
  });
  open((close) => h('form.pad', { onsubmit: go(true, close) }, h('h2', null, 'What did you save?'), h('textarea', { keep: 'lp:paste', rows: 8, maxLength: 60_000, 'aria-label': 'What you saved', placeholder: 'Paste one post, or a whole list of them.' }), h('small.muted', null, HIDES),
    h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Sort it now'), btn('Keep it for later', go(false, close)), btn('Cancel', close, { quiet: true }))), { label: 'Paste what you saved' });
}
function dropbox(ctx, l) {
  const awake = l.aims.filter((a) => a.active), busy = !!B.out(l), k = 'lp:in', one = awake.length === 1 ? awake[0].id : '', aim = () => { const v = typed('lp:for', one); return awake.some((a) => a.id === v) ? v : ''; };
  const go = (read) => press(async () => { await take(ctx, boxed(k), aim(), read); });
  // What is typed and what waits are sorted together, so there is one button for both.
  const sortAll = (e) => (typed(k).trim() || !l.fresh ? go(true) : lookNow(ctx, null))(e);
  const name = (f) => (f.mine ? 'You' : f.who ? `@${f.who}` : f.source), blank = l.finds.filter(wordless).length, total = Math.max(l.finds.length, l.findsTotal ?? 0), unseen = total - l.finds.length;
  const further = press(async () => { every = true; if (unseen) { links = B.further(l.finds.length, total); await ctx.load('loop'); } ctx.render(); });
  return h('section.dropin', null, h('form', { onsubmit: go(false) }, h('textarea', { keep: k, rows: 2, placeholder: 'Paste posts, links or a thought', 'aria-label': 'Paste posts, links or a thought', maxLength: 60_000 }),
    awake.length > 1 && h('select', { keep: 'lp:for', value: '', 'aria-label': 'For which goal' }, h('option', { value: '' }, 'For any of my goals'), awake.map((a) => h('option', { value: a.id }, a.title))),
    h('div.acts', null, btn('Sort now', sortAll, { disabled: busy, title: busy ? 'An agent is reading already' : 'An agent reads all of it once, for all your goals', f: 'readin' }), h('button.btn.quiet', { type: 'submit' }, 'Keep it for later'))),
    l.waits.length ? h('small.muted', null, `More waits outside: ${list(l.waits.map((x) => `${x.n} ${x.from === 'Hear' ? 'under Hear' : `in ${x.from}`}`))}. They come in as these are read.`) : null,
    l.finds.length ? h('details', { 'data-f': 'fresh' }, h('summary', null, h('small', null, l.fresh ? `${plural(l.fresh, 'new thing')}, ${l.on && l.tonight?.sort ? 'sorted tonight' : 'not sorted yet'}` : 'Not sorted yet'), blank ? chip(blank === 1 || unseen ? 'Words missing' : `${blank} without words`, 'need') : null), h('ul.rows', null, l.finds.slice(0, every ? undefined : 8).map((f) => h('li.said', { 'data-row': `fi:${f.id}`, 'data-ask': true }, h('span.grow', null, h('b.clip', null, f.text || f.url), h('small', null, `${name(f)}, ${ago(f.at)}${f.reads ? '. Read once, and nothing was said about it' : ''}${f.by === 'You' ? '' : f.ref ? `, from ${f.ref.startsWith('issue:') ? 'GitHub' : 'Hear'}` : `, from ${f.by}`}`), wordless(f) && h('button.textlink', { onclick: () => wordsDialog(ctx, f), 'data-f': `wf${f.id}` }, 'Only the link. Paste the words')), f.url && h('a.icon', { href: f.url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': 'Open it' }, icon('out')), h('button.icon', { 'aria-label': 'Throw it away', 'data-f': `df${f.id}`, onclick: press(async () => { await api('loop/dropfind', { id: f.id }); await ctx.load('loop'); }) }, icon('close'))))), (every ? unseen > 0 : total > 8) && btn(every ? `Show more. ${plural(unseen, 'older one', 'older ones')}` : `Show all ${total}`, further, { quiet: true, f: 'allfinds' })) : null,
    h('button.textlink', { onclick: () => botDialog(ctx, l), 'data-f': 'botlink' }, l.bot ? `${l.bot.by} brought ${l.bot.n}, ${ago(l.bot.at)}` : 'Or let a bot bring your bookmarks'));
}
const TASK = 'Every morning: call loop_wants to see what I am after. Look at my new bookmarks on X since your last run, and at posts from the last day that show something that really happened and fit one of those goals. Send them with loop_bring: the link, who wrote it, and their exact words. No summary, no opinion, no more than 20. Then send my follower count with reach_numbers.';
function botDialog(ctx, l) {
  open((close) => h('div.pad', null, h('h2', null, 'Let a bot bring your bookmarks'), l.bot && h('p', null, `Last delivery: ${l.bot.n} from ${l.bot.by}, ${ago(l.bot.at)}.`),
    h('ol.steps', null, h('li', null, h('b', null, 'Connect it once. '), 'In Settings, under your apps and bots. The guide for Grok is in docs/grok-bot.md.', h('div', null, btn('Open Settings', () => { close(); ctx.go('settings'); }, { quiet: true }))),
      h('li', null, h('b', null, 'Say which goals it may see. '), 'It sees the goal, and nothing of what came of it.', l.aims.length ? l.aims.map((a) => toggle(a.title, a.open, async (v, box) => { try { await api('loop/open', { id: a.id, on: v }); await ctx.load('loop'); } catch (e) { box.checked = !v; toast(e.message, true); } })) : h('p.muted', null, 'Add a goal first.')),
      h('li', null, h('b', null, 'Give it this task, every day. '), h('p.taskwords', null, TASK), btn('Copy the task', () => void copy(TASK), { icon: 'copy' }))),
    h('p.muted', null, 'Any bot that can use MCP and read X will do. The door was tested with a standard MCP client, not yet with Grok itself.'), h('div.acts', null, btn('Close', close))), { label: 'Let a bot bring them' });
}
/** A link sent here by a phone, a shortcut or a bookmark button. It is kept only when the owner presses, because any page can open an address. */
export function dropDialog(ctx, text) {
  // One that was sent here before and neither kept nor thrown away stays beside the new one.
  const K = ['lp:shared'], now = text.slice(0, 6000), had = typed(K[0], '').trim();
  if (had !== now.trim()) { if (had) setAside('shared', K); setTyped(K[0], now); }
  const go = (read, close) => press(async () => { if (await take(ctx, boxed(K[0]), null, read, true)) close(); });
  open((close) => {
    const body = h('form.pad', { onsubmit: go(false, close) }), draw = () => paint(body, h('h2', null, 'Keep this for the Loop?'), aside('shared', K, K, draw), h('textarea', { keep: K[0], rows: 5, required: true, maxLength: 6000, 'aria-label': 'What to keep' }), /^https:\/\/(\w+\.)?(x|twitter)\.com\//i.test(typed(K[0], '').trim()) && h('small.muted', null, HIDES), h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Keep it'), btn('Sort it now', go(true, close)), btn('Discard', () => { forget(...K); close(); }, { quiet: true })));
    draw();
    return body;
  }, { label: 'Keep this' });
}

/* ---- goals ---- */
function goal(ctx, l, a) {
  const more = a.sources.filter((s) => s.lean === 'more'), less = a.sources.filter((s) => s.lean === 'less'), dry = a.kind === 'saved' && !l.fresh;
  const why = (s) => (s.lean === 'more' ? (s.helped ? `${s.helped} helped${s.missed ? `, ${s.missed} did not` : ''}` : `you picked ${s.picked}`) : s.missed ? `${s.missed} did not help${s.helped ? `, ${s.helped} did` : ''}` : `you passed on ${s.no}`);
  return h('li.said', { 'data-row': `am:${a.id}` }, h('i.sq', { class: a.looking ? 'run' : a.active ? 'done' : 'off' }), h('div.grow', null, h('b', null, a.title), h('small', null, [a.looking ? `Looking, since ${ago(a.looking).replace(' ago', '')}` : !a.active ? 'Resting' : a.kind === 'saved' ? 'Reads what you bring in' : a.looked_at ? `Looked ${ago(a.looked_at)}` : 'Not looked at yet', a.active && (a.auto ? 'Tests the best by itself' : 'Asks you first')].filter(Boolean).join('. ')),
    a.asked ? h('small', null, `By itself, ${ago(a.asked.at)}: `, h('button.textlink', { 'data-f': `by${a.id}`, onclick: () => pick(ctx, a.asked.id) }, a.asked.title)) : null,
    a.looking && a.helper ? h('a.textlink', { href: a.helper }, 'Watch it') : null,
    more.length + less.length ? h('details', { 'data-f': `an:${a.id}` }, h('summary', null, h('small', null, 'What it learned')), more.length ? h('p.muted', null, 'Goes back to ', more.map((s, n) => [n ? '; ' : '', h('b', null, s.name), ` (${why(s)})`])) : null, less.length ? h('p.muted', null, 'Stays away from ', less.map((s, n) => [n ? '; ' : '', h('b', null, s.name), ` (${why(s)})`])) : null) : null),
    a.active && h('button.icon', { 'aria-label': `${a.kind === 'saved' ? 'Sort now' : 'Look now'}: ${a.title}`, title: dry ? 'Paste something in first' : a.kind === 'saved' ? 'Sort now' : 'Look now', 'data-f': `lk${a.id}`, disabled: dry || !!B.out(l), onclick: goNow(ctx, a) }, icon('search')),
    h('button.icon', { 'aria-label': `Change: ${a.title}`, title: 'Change', 'data-f': `ae${a.id}`, onclick: () => aimDialog(ctx, a, a.kind) }, icon('gear')));
}
const PRESET = { build: ['Make it better', 'What do people complain about in things like this, and what did someone show working lately?'], reach: ['Reach more people who would use what I make', 'How small accounts grew with work they really did, shown with numbers. Not growth tricks.'], saved: ['Use what I save', ''] };
const kindDialog = (ctx) => open((close) => h('div.pad', null, h('h2', null, 'What are you after?'), three((k) => { close(); aimDialog(ctx, null, k); }), h('div.acts', null, btn('Cancel', close, { quiet: true }))), { label: 'What kind of goal' });
const cameBack = (n) => (n ? `. ${plural(n, 'queued idea')} came back to the brief` : '');
function aimDialog(ctx, a = null, kind = 'build') {
  const { projects: ps, repos } = ctx.S.data.loop, k = (n) => `am:${a?.id ?? kind}:${n}`, all = ['t', 'l', 'c', 'w', 'r'].map(k);
  if (kind === 'saved' && !a) { if (!ctx.S.data.loop.aims.some((x) => x.kind === 'saved')) return pasteDialog(ctx); }
  if (kind === 'build' && !ps.length) return toast('Connect T3 Code and open a project in it first.', true);
  start(k('t'), a?.title ?? PRESET[kind][0]);
  start(k('l'), a?.look ?? PRESET[kind][1]);
  if (a?.proof) start(k('c'), a.proof);
  if (kind !== 'reach') start(k('w'), a?.t3_project ? `${a.machine}/${a.t3_project}` : kind === 'saved' ? 'none' : `${ps[0].machine}/${ps[0].id}`);
  let bots = a?.open ?? false, auto = a?.auto ?? false;
  const words = kind === 'reach', own = () => chosen(k('w'), ps)?.repo ?? null;
  if (a?.repo && a.repo !== own()) start(k('r'), a.repo); else if (a?.t3_project && !a.repo && own()) start(k('r'), 'none');
  const drop = (close) => { forget(...all); close(); };
  const d = open((close) => {
    const body = h('form.pad', { onsubmit: press(async () => {
      const was = snap(all), p = words ? null : chosen(k('w'), ps, kind === 'build' || typed(k('w'), 'none') !== 'none'), r = typed(k('r'), 'auto');
      // Who decides and who may see it are sent only if they were changed here. Another screen may have changed them since this one opened.
      const own_ = (v, had) => (a && v === had ? undefined : v);
      const saved = await api('loop/aim', { id: a?.id, rev: a?.rev, kind, title: typed(k('t')), look: typed(k('l')), proof: typed(k('c')), machine: p?.machine, t3Project: p?.id, repo: !p || r === 'none' ? null : r === 'auto' ? p.repo ?? null : r, auto: own_(auto, a?.auto), open: own_(bots, a?.open) });
      sent(was, close); await ctx.load('loop');
      toast(a ? `Saved${cameBack(saved.back)}` : 'Added', false, a || kind === 'saved' ? undefined : ['Look now', lookNow(ctx, saved.id)]);
    }) });
    const draw = () => paint(body, h('h2', null, a ? 'Change this goal' : FIRST.find(([x]) => x === kind)[2]),
      field('What I am after', h('input', { keep: k('t'), required: true, maxLength: 160 })), field('What to look for', h('textarea', { keep: k('l'), rows: 3, maxLength: 1000 }), kind === 'saved' ? 'It only reads what you or your bot bring in' : 'In your own words'),
      !words && field('Project', places(k('w'), ps, { change: draw, ...(kind === 'saved' ? { none: 'No project: only things to post or do' } : {}) }), 'Ideas are tested in a copy of it, never in it'),
      kind === 'build' && field('How will you see that it got better? (optional)', h('input', { keep: k('c'), maxLength: 300, placeholder: 'How many of my 20 test questions it answers' }), 'In words, or a command that gives a number. Without it the agent looks for the project’s own test'),
      h('div.field', null, h('span', null, words ? 'Before a post is written' : 'Before a test'), h('div.seg', { role: 'group', 'aria-label': 'Who decides' }, [[false, 'Ask me first'], [true, 'Do the best ones by itself']].map(([v, name]) => h('button', { type: 'button', 'aria-pressed': String(auto === v), 'data-f': `auto${v}`, onclick: () => { auto = v; draw(); } }, name))), h('small', null, auto ? `What it recommends and can show is ${words ? 'written' : 'tested'} right away, two at most each time. You still say yes or no to the result.` : `It comes to the brief. Nothing is ${words ? 'written' : 'tested'} until you press.`)),
      h('details', { 'data-f': k('more') }, h('summary', null, 'More'),
        !words && typed(k('w'), 'none') !== 'none' && field('Its repository on GitHub', h('select', { keep: k('r'), value: 'auto' }, h('option', { value: 'auto' }, own() ? `The one it came from: ${own()}` : 'None found for this project'), own() && h('option', { value: 'none' }, 'None'), [...new Set([...repos, a?.repo, typed(k('r'), null)])].filter((x) => x && !['auto', 'none', own()].includes(x)).map((x) => h('option', { value: x }, x))), 'Its pull requests, issues and roadmap belong together'),
        toggle('My bots may bring things for it', bots, (v) => { bots = v; }, 'They see the goal, not your ideas')),
      a?.queued ? h('small.muted', null, `${plural(a.queued, 'idea')} of it ${a.queued === 1 ? 'is' : 'are'} queued. Resting holds ${a.queued === 1 ? 'it' : 'them'} back. A change brings back to you what nobody approved. Removing it brings back everything.`) : null,
      h('div.acts', null, h('button.btn.main', { type: 'submit' }, a ? 'Save' : 'Add it'), a && btn(a.active ? 'Let it rest' : 'Wake it up', press(async () => { await api('loop/active', { id: a.id, on: !a.active }); close(); await ctx.load('loop'); })), a && btn('Remove', press(async () => { const r = await api('loop/dropaim', { id: a.id }); drop(close); await ctx.load('loop'); toast(`Gone. Its ideas stay${cameBack(r.back)}.`); }), { quiet: true }), btn('Cancel', () => drop(close), { quiet: true })));
    draw();
    return body;
  }, { label: 'A goal' });
  return d;
}

/* ---- the roadmap ---- */
const LANES = [['now', 'Now', 'Being worked on'], ['next', 'Next', 'Coming up'], ['later', 'Later', 'Maybe, one day'], ['shipped', 'Shipped', 'In the last 90 days']];
const heard = (x) => [x.comments && plural(x.comments, 'comment'), x.reactions && plural(x.reactions, 'reaction')].filter(Boolean);
/** The repository the owner looks at, the same one in both views. */
const picker = (ctx, list, r) => (list.length > 1 ? list.map((x) => h('button', { 'aria-pressed': String(x === r), 'data-f': `rp${x.id}`, onclick: () => { repo = x.id; manyIssues = 30; ctx.render(); } }, x.name ?? x.id)) : h('b', null, r.name ?? r.id));
function roadmap(ctx, g) {
  const r = g.roads.find((x) => x.id === repo) ?? g.roads[0];
  if (!r || !(LANES.some(([k]) => r.lanes[k].length) || r.loose.length || r.considering.length)) return [g.roads.length > 1 && h('div.filters', null, picker(ctx, g.roads, r)), h('div.empty', null, h('b', null, 'Your roadmap makes itself'), h('p', null, 'From ideas you keep, open pull requests, labels on issues, and what was merged.', r?.id ? ' Nothing like that is here yet.' : ' Follow a repository to fill it.'), !r?.id && btn('Follow a repository', () => ctx.go('github'), { main: true }))];
  const put = async (x, to) => { try { await api('github/lane', { repo: x.repo, n: x.n, lane: to }); await ctx.load('github'); } catch (e) { toast(e.message, true); } };
  const settled = (x) => x.kind === 'idea' || ['building', 'later'].includes(x.state), kind = { issue: 'Issue', pr: 'Pull request', release: 'Release' }, stage = { found: 'In the brief', queued: 'In the queue', trying: 'Being tested now', ready: 'Waits for your yes', building: 'Being built' };
  const one = (x, k) => h('li.rcard', { draggable: (x.kind === 'issue' || x.kind === 'pr') && k !== 'shipped' && !settled(x) ? 'true' : undefined, ondragstart: (e) => { dragged = x; e.dataTransfer?.setData('text/plain', x.title); }, ondragend: () => { dragged = null; } },
    h('div.l', null, h('i.sq', { class: k === 'shipped' ? 'done' : x.state === 'ready' ? 'need' : k === 'now' || x.state === 'trying' ? 'run' : 'off' }), x.idea ? h('button.grow', { onclick: () => show(ctx, x.idea) }, x.title) : h('a.grow', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, x.title)),
    h('div.m', null, h('small.grow', null, [kind[x.kind] && `${kind[x.kind]}${x.n ? ` #${x.n}` : ''}`, k === 'shipped' ? day(x.at) : stage[x.state], ...(k === 'shipped' ? [] : heard(x))].filter(Boolean).join(', ')), k === 'now' && checks(x.checks),
      x.kind === 'idea' && k !== 'considering' ? h('label.tick', { title: 'Also show this one on the page you publish' }, h('input', { type: 'checkbox', checked: x.public, 'data-f': `pub${x.idea}`, onchange: (e) => void press(async () => { await api('loop/public', { id: x.idea, on: e.target.checked }); await ctx.load('github'); })({ currentTarget: e.target }) }), h('small', null, 'On the public page')) : k !== 'shipped' && !settled(x) && h('select.tiny', { 'aria-label': `Where is ${x.title}`, 'data-f': `ln${x.key}`, value: x.moved ? k : '', onchange: (e) => put(x, e.target.value) }, h('option', { value: '' }, x.moved ? 'As GitHub says' : 'Move'), LANES.slice(0, 3).map(([v, n]) => h('option', { value: v }, n)))));
  const link = r.id ? `repo=${encodeURIComponent(r.id)}` : '';
  return [
    h('div.filters', null, picker(ctx, g.roads, r), h('span.grow'), h('a.btn.quiet', { href: `/roadmap-page${link && `?${link}`}`, target: '_blank' }, 'See the public page', icon('out')), h('a.btn.quiet', { href: `/roadmap-page?download${link && `&${link}`}`, download: 'roadmap.html' }, icon('down'), 'Save it')),
    h('div.lanes', null, LANES.map(([k, name, small]) => h('section', { class: `lane l-${k}`, ondragover: (e) => { if (dragged && k !== 'shipped') { e.preventDefault(); e.currentTarget.classList.add('over'); } }, ondragleave: (e) => e.currentTarget.classList.remove('over'), ondrop: (e) => { e.preventDefault(); e.currentTarget.classList.remove('over'); if (dragged && k !== 'shipped') void put(dragged, k); } },
      h('header', null, h('h2', null, name), h('small', null, k === 'now' && r.pace ? `Yours usually take ${plural(r.pace.days, 'day')}` : small)), h('ul', null, r.lanes[k].slice(0, 30).map((x) => one(x, k))), r.lanes[k].length > 30 && h('small.muted', null, `And ${r.lanes[k].length - 30} more on GitHub`), !r.lanes[k].length && h('p.muted', null, k === 'now' ? 'Nothing is under way' : 'Empty')))),
    r.considering.length ? h('section.card', null, h('header', null, h('h3', null, 'Considering'), h('small', null, 'Ideas in the Loop you have not said yes to. Never on the public page')), h('ul.loose', null, r.considering.slice(0, 40).map((x) => one(x, 'considering')))) : null,
    r.loose.length ? h('section.card', null, h('header', null, h('h3', null, 'Not on the roadmap yet'), h('small', null, 'Open issues nobody has placed. Drag one up, or choose')), h('ul.loose', null, r.loose.slice(0, 40).map((x) => one(x, 'loose')))) : null,
    h('small.muted', null, 'Moving something changes it here only. GitHub is not told.', r.pace ? ` The time is the middle of your last ${r.pace.n} finished ones, and only you see it.` : ''),
  ];
}

/* ---- GitHub ---- */
const picked = (g) => g.repos.find((r) => r.id === repo) ?? g.repos[0] ?? null;
const WHAT = { checks: 'A check failed', review: 'Waits for your review', new: 'New issue' };
/** What was new when this visit began stays on the page for all of it, though it is marked as seen. */
const visit = new Map();
export const leave = () => { visit.clear(); extra.clear(); links = 0; every = false; B.leave(); };
function waits(r) {
  if (!visit.has(r.id)) { visit.set(r.id, new Set(r.needs.filter((x) => x.why === 'new').map((x) => x.n))); if (!document.hidden) void api('github/seen', { id: r.id }).catch(() => undefined); }
  const had = visit.get(r.id), now = new Set(r.needs.map((x) => x.n));
  return [...r.needs, ...r.issues.filter((x) => had.has(x.n) && !now.has(x.n) && !x.idea).map((x) => ({ n: x.n, kind: 'issue', title: x.title, why: 'new', who: x.who, at: x.created_at }))];
}
function hubLine(g) {
  const r = picked(g);
  if (!r) return ['Follow a repository.', 'No sign-in needed.'];
  const n = waits(r).length;
  return [n ? `${word(n)} ${n === 1 ? 'thing' : 'things'} to look at.` : 'Nothing waits for you.', `${plural(r.stars, 'star')}${r.week ? `, ${r.week} this week` : ''}.`];
}
function addRepo(ctx, quietly) {
  return h('form.inline', { onsubmit: press(async () => { const was = snap(['gh:r']), r = await api('github/add', { repo: typed('gh:r') }); was.forget(); repo = r.id; await ctx.load('github', 'loop'); }) }, h('input', { keep: 'gh:r', placeholder: 'owner/name', 'aria-label': 'A repository to follow', required: true, spellcheck: false, autocapitalize: 'none' }), h(`button.btn${quietly ? '' : '.main'}`, { type: 'submit' }, 'Follow'));
}
function hub(ctx, g) {
  const r = picked(g);
  if (!r) return h('div.empty.wide-empty', null, h('b', null, 'Issues, pull requests, stars and releases, all here'), h('p', null, 'Type a repository. A public one needs no sign-in and no key. This only reads: nothing here can write to GitHub.'), addRepo(ctx));
  const f = r.from ?? null, tile = (n, name, more, href) => h(href ? 'a.tile' : 'div.tile', href ? { href, target: '_blank', rel: 'noopener noreferrer' } : null, h('small', null, name), h('b', null, n), h('small', null, more || ' ')), base = `https://github.com/${r.id}`, old = r.prs[0], wait = waits(r), link = (x) => `${base}/${x.kind === 'pr' ? 'pull' : 'issues'}/${x.n}`, none = !r.stars && r.days.every((d) => !d.new);
  const tryIt = (x) => (x.idea ? btn('In the Loop', () => show(ctx, x.idea), { quiet: true, f: `il${x.n}` }) : btn('Test it', () => issueDialog(ctx, g, r, x), { f: `it${x.n}`, title: 'An agent tests it first. You decide on the result' }));
  return h('div.hub', null,
    h('div.filters', null, picker(ctx, g.repos, r), h('small.muted.grow', null, r.error ? '' : `Read ${ago(r.read_at)}`), btn('Read it now', press(async () => { await api('github/read', { id: r.id }); await ctx.load('github'); }), { quiet: true, f: 'readnow' }), btn('Follow another', () => open((close) => h('div.pad', null, h('h2', null, 'Follow a repository'), addRepo(ctx, true), h('p.muted', null, 'A private one needs a key first, in Settings.'), h('ul.rows', null, g.repos.map((x) => h('li.said', null, h('span.grow', null, h('b', null, x.name ?? x.id)), btn('Stop following', press(async () => { await api('github/remove', { id: x.id }); close(); await ctx.load('github', 'loop'); }), { quiet: true, f: `rm${x.id}` })))), h('div.acts', null, btn('Close', close))), { label: 'Follow a repository' }), { quiet: true })),
    r.error && h('p.note', null, r.error), !r.error && r.missing && h('p.note', null, r.missing),
    wait.length ? h('section.card.alert', null, h('h2', null, 'Needs a look'), h('ul.rows', null, wait.slice(0, 12).map((x) => h('li.said', null, h('i.sq.need'), h('div.grow', null, h('a', { href: link(x), target: '_blank', rel: 'noopener noreferrer' }, h('b', null, x.title)), h('small', null, `${WHAT[x.why]}. #${x.n}${x.who ? ` by ${x.who}` : ''}, ${ago(x.at)}`)), x.why === 'new' ? tryIt(r.issues.find((y) => y.n === x.n) ?? x) : out(link(x), 'Open')))), wait.length > 12 && h('small.muted', null, `And ${wait.length - 12} more in the lists below`)) : null,
    h('div.tiles', null, tile(nf(r.stars), 'Stars', r.week === null ? '' : `${r.week ? `+${r.week}` : 'None'} this week, ${r.last ?? 0} the week before`, `${base}/stargazers`), tile(nf(r.issues.length), 'Open issues', r.issues.some((x) => !x.mine) ? `${r.issues.filter((x) => !x.mine).length} from other people` : 'None from other people', `${base}/issues`), tile(nf(r.prs.length), 'Open pull requests', old ? `The oldest waits ${plural(Math.max(1, Math.round((Date.now() - old.created_at) / DAY)), 'day')}` : `${plural(r.merged, 'one', 'ones')} merged this month`, `${base}/pulls`), tile(nf(r.forks), 'Forks', `${plural(r.watchers ?? 0, 'person watches', 'people watch')}`, `${base}/forks`), tile(r.release ? r.release.tag : 'None', 'Latest release', r.release ? ago(r.release.at) : 'Nothing released yet', `${base}/releases`)),
    h('section.card', null, h('header', null, h('h3', null, 'Stars, and what you did'), none ? null : h('small', null, 'The last twelve weeks')),
      none ? h('p.muted', null, 'No stars yet. The line starts with the first one, and shows what you posted or released that day.') : starChart(r),
      !none && !r.exact && h('small.muted', null, 'Some stars were taken back since, so the older days show a few too little.'),
      r.after.length ? [h('h3', null, 'That day and the next two'), h('ul.after', null, r.after.slice(0, 8).map((e) => h('li', null, icon({ release: 'flag', episode: 'video', article: 'article', graphic: 'graphic', video: 'video' }[e.list[0].what] ?? 'post'), h('span.grow', null, e.list.map((x, n) => [n ? ', and ' : '', x.url ? h('a.plain', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, x.title) : x.title]), h('small', null, ` ${day(e.at)}`)), h('b.num', null, e.after === null ? 'Too soon' : plural(e.after, 'star')), h('small', null, e.after === null || e.usual === null ? '' : ((said) => (e.after >= 3 && e.after >= e.usual * 2 ? chip(said, 'ok') : said))(!e.usual ? 'Usually none' : e.usual < 1 ? 'Usually less than 1' : `Usually ${nf(Math.round(e.usual))}`))))), h('small.muted', null, 'Stars that came after something did not always come because of it.')] : none ? null : h('p.muted', null, 'Posts and releases show up on this line, so you can see what moved it.')),
    f ? funnel(r, f) : null,
    h('div.pair2', null,
      h('section', null, h('h3', null, 'Pull requests'), r.prs.length ? h('ul.rows', null, r.prs.slice(0, 30).map((p) => h('li.said', null, h('i.sq', { class: p.checks === 'failed' || (!p.mine && !p.draft) ? 'need' : 'run' }), h('div.grow', null, h('a', { href: link({ ...p, kind: 'pr' }), target: '_blank', rel: 'noopener noreferrer' }, h('b', null, p.title)), h('small', null, `#${p.n} by ${p.mine ? 'you or your team' : p.who}, ${ago(p.created_at)}${p.draft ? '. A draft' : ''}${p.checks === null ? '. Checks not read yet' : ''}`)), checks(p.checks)))) : h('p.muted', null, 'None open.')),
      h('section', null, h('h3', null, 'Issues, most talked about first'), r.issues.length ? h('ul.rows', null, r.issues.slice(0, manyIssues).map((x) => h('li.said', null, h('i.sq', { class: x.mine ? 'done' : 'need' }), h('div.grow', null, h('a', { href: link(x), target: '_blank', rel: 'noopener noreferrer' }, h('b', null, x.title)), h('small', null, [`#${x.n} by ${x.mine ? 'you or your team' : x.who}, ${ago(x.created_at)}`, heard(x).join(', ')].filter(Boolean).join('. ')), x.labels.length ? h('div.labels', null, x.labels.slice(0, 4).map((n) => chip(n))) : null), tryIt(x)))) : h('p.muted', null, 'None open.'), r.issues.length > manyIssues && btn(`Show more. ${r.issues.length - manyIssues} are left`, () => { manyIssues += 60; ctx.render(); }, { quiet: true, f: 'moreissues' }))));
}
function funnel(r, f) {
  return h('section.card', null, h('header', null, h('h3', null, 'Who came by'), h('small', null, 'Two weeks, as GitHub counts it')), h('div.tiles', null, h('div.tile', null, h('small', null, 'Visitors'), h('b', null, nf(r.visitors)), h('small', null, `${nf(r.views)} views`)), h('div.tile', null, h('small', null, 'Downloaded the code'), h('b', null, nf(r.clones)), h('small', null, 'different people or machines')), f.length ? h('div.tile.wide-tile', null, h('small', null, 'Where they came from'), h('ul.from', null, f.slice(0, 5).map((x) => h('li', null, h('span', null, x.name), h('div.ba', null, h('i.now', { vars: { width: `${(x.n / f[0].n) * 100}%` } })), h('b', null, nf(x.n)))))) : null));
}
/** The whole request first, read when it is opened. Then where to try it: the project this repository belongs to, if one does. */
function issueDialog(ctx, g, r, x) {
  if (!g.projects.length) return toast('Connect T3 Code and open a project in it first.', true);
  const k = `is:${r.id}`, ps = [...g.projects].sort((a, b) => (b.repo === r.id) - (a.repo === r.id)), said = h('div.said-text.issue-text', null, h('span.muted', null, 'Reading it'));
  void api(`issue?repo=${encodeURIComponent(r.id)}&n=${x.n}`).then((v) => said.replaceChildren(v.text || (ctx.S.demo ? 'The demo asks GitHub nothing, so only the title is here.' : 'Only a title. Nothing else was written.')), (e) => said.replaceChildren(e.message));
  open((close) => h('div.pad', null, h('h2', null, x.title), h('small.muted', null, [`#${x.n} by ${x.mine ? 'you or your team' : x.who}, ${ago(x.created_at ?? x.at)}`, ...heard(x)].join(', ')), said, field('Test it in', places(k, ps)), ps.some((p) => p.repo === r.id) ? null : h('small.warn', null, `None of your projects is known to be ${r.name ?? r.id}. Choose the right one.`), h('small.muted', null, 'An agent builds the smallest version in its own copy and shows you before and after. Then you say yes or no. Nothing is written to GitHub.'), h('div.acts', null, btn('Test it', press(async () => { const same = B.since(ctx), p = chosen(k, ps, true), a = await api('loop/issue', { repo: r.id, n: x.n, machine: p.machine, t3Project: p.id }); close(); await ctx.load('loop', 'github'); landed(ctx, a, same); }), { main: true }), out(`https://github.com/${r.id}/issues/${x.n}`, 'Open on GitHub'), btn('Cancel', close, { quiet: true }))), { label: 'Test it first' });
}

/** One line, with a block on it for each post and release. Pointing at a day says what it holds. */
function starChart(r) {
  const NS = 'http://www.w3.org/2000/svg', d = r.days, lo0 = d[0].total, hi0 = d.at(-1).total, from0 = hi0 >= lo0 * 1.4, span = Math.max(4, from0 ? hi0 : hi0 - lo0), pow = 10 ** Math.floor(Math.log10(span / 2)), st = Math.max(1, [1, 2, 5, 10].map((m) => m * pow).find((m) => span / m <= 4) ?? pow * 10), lo = from0 ? 0 : Math.floor(lo0 / st) * st, hi = Math.max(lo + st * 2, Math.ceil(hi0 / st) * st);
  const X = (i) => (i / (d.length - 1)) * 100, Y = (v) => 100 - ((v - lo) / (hi - lo)) * 100, v = document.createElementNS(NS, 'svg'), path = (dd, cls) => { const p = document.createElementNS(NS, 'path'); p.setAttribute('d', dd); p.setAttribute('class', cls); v.append(p); };
  v.setAttribute('viewBox', '0 0 100 100');
  v.setAttribute('preserveAspectRatio', 'none');
  v.setAttribute('aria-hidden', 'true');
  const ticks = [];
  for (let n = lo; n <= hi; n += st) { ticks.push(n); path(`M0 ${Y(n)}H100`, 'grid'); }
  const line = d.map((x, i) => `${i ? 'L' : 'M'}${X(i).toFixed(2)} ${Y(x.total).toFixed(2)}`).join('');
  // Filled only when it stands on zero. Otherwise the area would say more than the numbers do.
  if (!lo) path(`${line}L100 100L0 100Z`, 'area');
  path(line, 'line');
  const idx = (t) => d.findIndex((x) => x.day === new Date(t).toISOString().slice(0, 10)), spots = new Map();
  const did = r.after.flatMap((e) => e.list);
  for (const e of did) { const i = idx(e.at); if (i >= 0) spots.set(i, [...(spots.get(i) ?? []), e]); }
  const cross = h('i.cross'), tip = h('div.tip'), plot = h('div.plot', { role: 'img', tabindex: '0', 'aria-label': `Stars: ${nf(lo0)} on ${day(Date.parse(d[0].day))}, ${nf(hi0)} today. ${plural(did.length, 'post or release', 'posts and releases')} in between. The numbers are in the table below.` }, v, [...spots].map(([i, l]) => h('i.spot', { class: l.some((e) => e.what === 'release') ? 'rel' : '', vars: { left: `${X(i)}%`, top: `${Y(d[i].total)}%` } })), h('b.end', { vars: { top: `${Y(hi0)}%` } }, nf(hi0)), cross, tip);
  let at = d.length - 1;
  const point = (i) => {
    at = Math.max(0, Math.min(d.length - 1, i));
    const x = d[at], l = spots.get(at) ?? [];
    tip.replaceChildren(h('b', null, `${nf(x.total)} stars`), h('small', null, `${day(Date.parse(`${x.day}T12:00`))}${x.new === null ? '' : `, ${x.new ? `${x.new} new` : 'none new'}`}${x.visitors === null ? '' : `, ${plural(x.visitors, 'visitor')}`}`), ...l.map((e) => h('small', null, `${e.what === 'release' ? 'Released' : 'Posted'}: ${e.title}`)));
    for (const [e, on] of [[cross, true], [tip, true]]) e.classList.toggle('on', on);
    cross.style.setProperty('left', `${X(at)}%`);
    tip.style.setProperty('left', `${Math.max(14, Math.min(86, X(at)))}%`);
    tip.style.setProperty('top', `${Y(x.total)}%`);
  }, hide = () => { cross.classList.remove('on'); tip.classList.remove('on'); };
  plot.addEventListener('pointermove', (e) => { const b = plot.getBoundingClientRect(); point(Math.round(((e.clientX - b.left) / b.width) * (d.length - 1))); });
  plot.addEventListener('pointerleave', hide);
  plot.addEventListener('blur', hide);
  plot.addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); point(at + (e.key === 'ArrowLeft' ? -1 : 1)); } });
  const weeks = Array.from({ length: 12 }, (_, w) => d.slice(w * 7, w * 7 + 7));
  return h('div.starchart', null, h('div.yax', { 'aria-hidden': 'true' }, ticks.map((n) => h('small', { vars: { top: `${Y(n)}%` } }, nf(n)))), plot, h('div.xax', { 'aria-hidden': 'true' }, [0, 28, 56, 83].map((i) => h('small', null, i === 83 ? 'Today' : day(Date.parse(`${d[i].day}T12:00`))))), h('div.key', null, h('span', null, h('i'), 'A post'), h('span', null, h('i.g'), 'A release')),
    h('details', { 'data-f': 'startable' }, h('summary', null, h('small', null, 'As a table')), h('table', null, h('thead', null, h('tr', null, h('th', null, 'Week from'), h('th', null, 'New stars'), h('th', null, 'In all'))), h('tbody', null, weeks.reverse().map((w) => h('tr', null, h('td', null, day(Date.parse(`${w[0].day}T12:00`))), h('td', null, w.some((x) => x.new === null) ? 'Not known' : String(w.reduce((a, x) => a + x.new, 0))), h('td', null, nf(w.at(-1).total))))))));
}
/** In Settings: the key, for private repositories and visitor counts. */
export function keyCard(ctx) {
  const g = ctx.S.data.github;
  if (!g) return null;
  return h('details.card.fold', { 'data-f': 'set:GitHub' }, h('summary', null, h('h2', null, 'GitHub'), g.key ? chip('Key kept', 'ok') : null), h('p.muted', null, 'Public repositories need nothing. A key adds private ones, visitors and downloads, and a fresh look every ten minutes instead of every hour. Make a fine-grained one that can only read: Contents, Issues, Pull requests, Checks and Administration. It stays on this machine, outside every backup.'),
    ctx.S.demo ? h('p.muted', null, 'The demo has example repositories and asks GitHub nothing.') : g.key ? h('div.acts', null, btn('Take the key out', press(async () => { await api('github/key', { key: '' }); await ctx.load('github'); }, 'Gone from this machine. Delete it on GitHub too.'))) : h('form.inline', { onsubmit: press(async (e) => { const i = e.currentTarget.querySelector('input'); await api('github/key', { key: i.value }); i.value = ''; await ctx.load('github'); }, 'It works, and it is kept') }, h('input', { type: 'password', autocomplete: 'off', placeholder: 'github_pat_', 'aria-label': 'GitHub key', required: true }), h('button.btn', { type: 'submit' }, 'Keep it'), out('https://github.com/settings/personal-access-tokens/new', 'Make one')));
}
