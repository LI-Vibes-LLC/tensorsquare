// Model tests: the same words to two models, one after the other. People vote on your website before they learn who made what.
import { as64, cut, piece, SECS } from './film.js';
import { show as showPage } from './site.js';
import { ago, api, btn, chip, chosen, confirm, field, forget, h, icon, nf, open, paint, places, plural, press, sent, snap, toast, typed, word } from './ui.js';

const MOVING = ['sending', 'publishing', 'leaving'], all = (d) => d.tests?.tests ?? [], models = (d) => d.tests?.models ?? [], two = (t) => t.runs.length === 2;
const NO = 'No project, an empty folder', LANE = 12;
/** One that is only being typed. It becomes a test when the owner keeps it or starts it. */
const BLANK = { id: 'new', title: '', prompt: '', question: 'Which one is better?', minutes: 60, runs: [], machine: null, said: null, asked: null };
/** How long a turn was. One that was over quickly is told in seconds. */
const lasted = (m) => (m < 2 ? plural(Math.round(m * 60), 'second') : plural(m, 'minute'));
/** What a test is waiting for, in words. */
function says(t) {
  const s = t.site;
  if (t.state === 'draft') return t.prompt && t.runs.length ? 'Ready to start' : 'Not filled in yet';
  if (t.state === 'running') return 'Running';
  if (t.state === 'stopped') return 'It stopped';
  if (t.state === 'writing') return 'An agent describes both, without knowing who is who';
  if (t.missing.length) return `${t.missing.length} to do`;
  if (!s) return 'Ready for your website';
  if (s.state !== 'live') return { draft: 'Its page has no preview yet', sending: 'The preview is being built', preview: 'Its page waits for your yes', publishing: 'Going live', leaving: 'Coming down', back: 'Taken back', failed: 'Its page did not work' }[s.state] ?? s.state;
  return !two(t) ? 'On your website' : s.was === 'closed' ? 'The vote is over' : s.was === 'revealed' ? 'Everybody knows who was who' : t.due ? 'A day has passed. Show who was who?' : 'People are voting';
}
/** Does it wait for the owner? A draft that nobody filled in asks for nothing. */
const asks = (t) => t.state === 'stopped' || (t.state === 'ready' && (t.missing.length > 0 || t.due || !t.site || ['draft', 'preview', 'failed'].includes(t.site.state))), busy = (t) => ['running', 'writing'].includes(t.state) || MOVING.includes(t.site?.state);
const over = (t) => t.state === 'ready' && t.site?.state === 'live' && (!two(t) || t.site.was === 'closed');

/* ---- what the rest of the Square shows of it ---- */
export function lights(d, ctx) {
  return all(d).filter((t) => t.state !== 'draft').map((t) => ({ state: asks(t) ? 'need' : busy(t) ? 'run' : 'done', title: `${t.title}. ${says(t)}`, go: () => show(ctx, t.id) }));
}
export const needsYou = (d) => all(d).some(asks);
export function door(ctx) {
  const l = all(ctx.S.data), wait = l.filter(asks).length, now = l.find((t) => t.state === 'running');
  if (!ctx.S.data.tests?.tests) return null;
  return h('button.row.sitedoor', { 'data-f': 'totests', onclick: () => ctx.go('tests') }, h('i.sq', { class: wait ? 'need' : now ? 'run' : l.some((t) => t.site?.state === 'live') ? 'done' : 'off' }), h('span.grow', null, h('b', null, 'Model tests'), h('small', null, now ? `${now.title} is running` : wait ? `${plural(wait, 'test')} ${wait === 1 ? 'needs' : 'need'} you` : l.length ? plural(l.length, 'test') : 'Two models, the same words. People vote blind')), icon('back', 'turn'));
}
/** Opens the page on one test, and stands there. */
export async function show(ctx, id) {
  ctx.go('tests');
  await ctx.load('tests');
  await new Promise((r) => setTimeout(r));
  const r = [...document.querySelectorAll('[data-row]')].find((e) => e.dataset.row === `mt:${id}`);
  if (!r) return;
  r.tabIndex = -1;
  r.focus();
  r.scrollIntoView({ block: 'nearest' });
}
/** Somebody wished for it. Their words stand beside it, and the owner writes what goes to the models. */
export const fromWish = (ctx, x) => press(async () => { const t = await api('tests/make', { heard: x.id }); await ctx.load('tests', 'hear'); await show(ctx, t.id); fill(ctx, all(ctx.S.data).find((y) => y.id === t.id) ?? t); });

/* ---- the page ---- */
let clock = 0;
export function page(ctx) {
  const d = ctx.S.data, l = all(d);
  if (!d.tests?.tests) return h('p.muted', null, ctx.S.fail?.tests ?? 'Loading');
  const run = l.filter((t) => t.state === 'running' || t.state === 'stopped'), open_ = l.filter((t) => ['writing', 'ready'].includes(t.state) && !over(t)).sort((a, b) => asks(b) - asks(a)), drafts = l.filter((t) => t.state === 'draft'), done = l.filter(over), need = l.filter(asks).length;
  // The minutes go on while nothing else changes.
  clearTimeout(clock);
  if (run.some((t) => t.state === 'running')) clock = setTimeout(() => { if (ctx.S.view === 'tests') ctx.render(); }, 20_000);
  const [a, b] = run[0]?.state === 'running' ? [`${run[0].title} is running.`, need ? `${word(need)} ${need === 1 ? 'test needs' : 'tests need'} you.` : ''] : need ? [`${word(need)} ${need === 1 ? 'test needs' : 'tests need'} you.`, ''] : ['Same words, two models.', 'People vote before they know who made what.'];
  return h('div.loop-page', null,
    h('header.loophead', null, h('button.icon', { 'aria-label': 'Back to Share', onclick: () => ctx.go('share') }, icon('back')), h('h1.grow', null, a, ' ', h('em', { class: need && b ? 'need' : '' }, b)), btn('New test', make(ctx), { main: !open_.length && !run.length, icon: 'plus', f: 'newtest' })),
    h('div.split', null,
      h('div.sitemain', null,
        run.map((t) => running(ctx, t)), open_.map((t) => card(ctx, t)),
        drafts.length > 0 && h('section', null, h('h3.sec', null, 'Not started'), h('ul.rows', null, drafts.map((t) => draft(ctx, t)))),
        done.length > 0 && h('section', null, h('h3.sec', null, 'Over'), h('ul.rows', null, done.map((t) => ended(ctx, t)))),
        !l.length && h('div.empty', null, h('b', null, 'No test yet'), h('p', null, 'Write down one job. Two models do it, one after the other, each alone. You put both results on your website, and people vote before they see the names.'), btn('Make the first one', make(ctx), { main: true }))),
      h('aside', null, wishes(ctx), yours(ctx), h('section.card', null, h('h3', null, 'What makes it fair'), h('ul.plainlist', null, ['Both get your words and nothing else.', 'One at a time, each in a copy of its own.', 'Letters and turns are drawn.', 'Whoever describes them does not know who is who.', 'If somebody helped, or something else ran on the computer, the page says so.'].map((x) => h('li', null, x)))))));
}
const make = (ctx) => () => fill(ctx, BLANK);
/** Every press names the version that was on the screen. If it is not the newest any more, the page shows what is there now. */
const act = (ctx, path, t, more = {}) => async () => {
  try { return await api(`tests/${path}`, { id: t.id, rev: t.rev, ...more }); } catch (e) { if (e.status === 409) await ctx.load('tests'); throw e; } finally { void ctx.load('tests', 'site'); }
};

/* ---- one that runs ---- */
function lane(t, r) {
  const at = r.state === 'runs' ? (r.from ? (Date.now() - r.from) / 60_000 : 0) : r.minutes ?? 0, on = r.state === 'waits' ? 0 : Math.max(1, Math.min(LANE, Math.round((at / t.minutes) * LANE)));
  const text = r.state === 'waits' ? 'Waits for its turn' : r.state === 'runs' ? (!r.thread ? 'Being started' : r.waiting ? 'It asks something. Nobody answers in a test' : r.from ? `At work for ${plural(Math.max(1, Math.round(at)), 'minute')}` : 'Just started') : r.state === 'late' ? `Stopped after ${lasted(r.minutes)}` : r.state === 'broke' ? `It ended early, after ${lasted(r.minutes)}` : `Done in ${lasted(r.minutes)}`;
  return h('div.racer', { class: r.state }, h('b.letter', null, r.letter), h('div.grow', null, h('b', null, r.name), h('div.blocks', { role: 'img', 'aria-label': `${text}, of ${t.minutes} at most` }, Array.from({ length: LANE }, (_, i) => h('i', { class: i < on ? 'on' : '' }))), h('small', null, text)), r.link && h('a.btn.quiet', { href: r.link, 'data-f': `t3${t.id}${r.letter}` }, 'Open in T3 Code', icon('out')));
}
function running(ctx, t) {
  const stop = t.state === 'stopped', at = !stop && t.runs.find((r) => r.state === 'runs' && r.thread);
  return h('section.card', { 'data-row': `mt:${t.id}`, 'data-ask': stop, class: stop ? 'alert' : '' }, h('header', null, h('h2', null, t.title), chip(says(t), stop ? 'need' : '')),
    h('div.race', null, [...t.runs].sort((a, b) => a.turn - b.turn).map((r) => lane(t, r))), t.error && h('p.note', null, t.error),
    h('footer', null, stop && btn('Go on', press(act(ctx, 'resume', t)), { main: true, f: `go${t.id}` }), at && btn(`End ${at.letter} now`, press(async () => { if (await confirm(`End ${at.letter} now?`, 'What it made until now counts, and the page says that it was stopped.', 'End it')) await act(ctx, 'end', t, { letter: at.letter })(); }), { f: `end${t.id}` }), over_(ctx, t), stop && bin(ctx, t)));
}
const over_ = (ctx, t) => btn('Start over', press(async () => { if (await confirm('Start over?', `${two(t) ? 'Both begin' : 'It begins'} again from nothing, and what ${two(t) ? 'they' : 'it'} made is thrown away. The page will say that it is a second try.`, 'Start over')) await act(ctx, 'again', t)(); }), { quiet: true, f: `again${t.id}` });
const bin = (ctx, t) => btn('Throw it away', press(async () => { if (await confirm('Throw this test away?', t.state === 'draft' ? 'What you typed for it goes too.' : 'The descriptions and pictures here go. What the models made stays in T3 Code.', 'Throw it away')) { await act(ctx, 'bin', t)(); forgetDraft(t); } }), { quiet: true, f: `bin${t.id}` });

/* ---- one with results ---- */
function card(ctx, t) {
  const s = t.site, on = !!ctx.S.data.site?.site, need = asks(t), known = s?.was === 'revealed' || s?.was === 'closed', bare = on && t.state === 'ready' && s?.state !== 'live' ? onlyLoops(ctx, t) : [];
  const main = t.state !== 'ready' || t.missing.length ? null : !on ? btn('Connect your website', () => ctx.go('site'), { main: true, f: `con${t.id}` })
    : !s ? btn('Make its page', press(async () => { await act(ctx, 'site', t)(); await showPage(ctx, t.id); toast('Its page is made. Look at the preview before it goes out.'); }), { main: true, f: `page${t.id}` })
      : s.state !== 'live' ? btn('Go to its page', () => showPage(ctx, t.id), { main: need, f: `page${t.id}` })
        : two(t) && s.was === 'open' ? btn('Show who was who', press(async () => { if (await confirm('Show everybody who was who?', `${t.runs.map((r) => `${r.letter} was ${r.name}`).join(', ')}. It goes to your website right away. Voting goes on, and people who come later see the names first.`, 'Show it')) await act(ctx, 'reveal', t)(); }, () => ''), { main: t.due, f: `reveal${t.id}` })
          : two(t) && s.was === 'revealed' ? btn('End the vote', press(async () => { if (await confirm('End the vote?', 'The count that stands there now is the last one.', 'End it')) await act(ctx, 'close', t)(); }), { f: `close${t.id}` }) : null;
  return h('section.card.yes', { 'data-row': `mt:${t.id}`, 'data-ask': need, class: need ? 'alert' : '' },
    h('header', null, h('span.eyebrow', null, known ? 'Everybody knows' : two(t) ? 'Blind until you show the names' : 'One model, only to show'), chip(says(t), need ? 'need' : '')),
    h('h2', null, t.title), h('p.lead', null, t.question), votes(t),
    h('div.versus', { class: two(t) ? '' : 'alone' }, t.runs.map((r) => side(ctx, t, r))),
    t.media.some((m) => m.on === 'both') && h('div.shown', null, h('small', null, 'Both together'), things(ctx, t, 'both')),
    t.error && t.state === 'ready' && h('p.note', null, t.error),
    t.unsourced.length > 0 && t.state === 'ready' && h('div.note', null, h('div.grow', null, h('b', null, `Nothing the models said shows ${t.unsourced.length === 1 ? 'this number' : 'these numbers'}`), h('ul.plainlist', null, t.stand.map((x) => h('li', null, x.shown)))), btn(t.unsourced.length === 1 ? 'I checked it' : 'I checked them', press(act(ctx, 'vouch', t)), { f: `v${t.id}` })),
    t.state === 'ready' && t.missing.length > 0 && h('ul.plainlist', null, t.missing.filter((x) => !/^Check these numbers/.test(x)).map((x) => h('li', null, x))),
    bare.length > 0 && h('p.note', null, `Of ${bare.join(' and ')} there is only a loop, and your website has not said that it plays loops. Look at the preview whether something stands there. If not, show a picture as well.`),
    [...t.auto, ...t.notes].length > 0 && h('div', null, h('small', null, 'The page will also say'), h('ul.plainlist', null, [...t.auto, ...t.notes].map((x) => h('li', null, x)))),
    t.posts.length > 0 && h('div', null, h('small', null, 'Posts for X, for you to post by hand'), h('div.chips', null, t.posts.map((p) => h('button.chip', { type: 'button', 'data-f': `po${p.id}`, onclick: () => ctx.openPiece(p.id) }, p.status === 'posted' ? `${p.title}, posted` : p.title)))),
    h('footer', null, main, s?.url && s.state === 'live' && h('a.btn', { href: s.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open the page', icon('out')),
      t.state === 'ready' && !known && [btn('Change the words', () => words(ctx, t), { quiet: !!main, f: `w${t.id}` }), two(t) && btn('Show both together', () => showDialog(ctx, t, 'both'), { quiet: true, f: `sb${t.id}` })]),
    t.state === 'ready' && s?.onSite == null && h('details', { 'data-f': `more${t.id}` }, h('summary', null, 'Something is not right'), h('div.acts', null, btn('Let an agent describe it again', press(act(ctx, 'write', t), 'An agent is on it'), { quiet: true, f: `re${t.id}` }), !MOVING.includes(s?.state) && [over_(ctx, t), bin(ctx, t)])));
}
function side(ctx, t, r) {
  const w = t.words[r.letter], can = t.state === 'ready' && !['revealed', 'closed'].includes(t.page), odd = r.ran && r.ran !== r.model && !r.ran.startsWith(r.model) && !r.model.startsWith(r.ran);
  return h('div.vs', null, h('div.vshead', null, h('b.letter', null, r.letter), h('div.grow', null, h('b', null, r.name), h('small', null, [r.state === 'late' ? `stopped after ${lasted(r.minutes)}` : r.state === 'broke' ? `ended early, after ${lasted(r.minutes)}` : lasted(r.minutes), r.tokens !== null && `${nf(r.tokens)} tokens written`].filter(Boolean).join(', ')))),
    odd && h('p.badtext', null, `T3 Code says that ${r.ran} ran, not ${r.model}. Start over if that is not who you mean.`),
    w ? h('p', null, w.summary) : t.state === 'writing' && h('p.muted', null, 'Being described'), w?.wrong.length > 0 && h('div', null, h('small', null, 'What went wrong'), h('ul.plainlist', null, w.wrong.map((x) => h('li', null, x)))),
    things(ctx, t, r.letter), h('div.acts', null, can && btn(t.media.some((m) => m.on === r.letter) ? 'Show more of it' : 'Show what it made', () => showDialog(ctx, t, r.letter), { f: `sh${t.id}${r.letter}`, icon: 'plus' }), can && btn(t.media.some((m) => m.on === r.letter && m.type === 'loop') ? 'Another loop' : 'Make a loop', () => loopDialog(ctx, t, r.letter), { quiet: true, f: `lp${t.id}${r.letter}`, title: 'A few seconds of its film that play by themselves on your website' }), r.link && h('a.btn.quiet', { href: r.link }, 'T3 Code', icon('out'))));
}
/** Letters of which there is nothing but a loop, while the website has not said that it plays any. Older ones leave it out, and then their side is empty. */
const onlyLoops = (ctx, t) => (ctx.S.data.site?.site?.loops ? [] : t.runs.map((r) => r.letter).filter((l) => { const m = t.media.filter((x) => x.on === l); return m.length > 0 && m.every((x) => x.type === 'loop'); }));
/** Somebody who wants a still page gets one. */
const still = () => document.documentElement.dataset.motion === 'off' || matchMedia('(prefers-reduced-motion: reduce)').matches;
const things = (ctx, t, on) => { const l = t.media.map((m, n) => [m, n]).filter(([m]) => m.on === on); return l.length > 0 && h('div.things', null, l.map(([m, n]) => h('figure', null,
  m.type === 'loop' ? h('video', { src: `/files/${m.value}`, poster: `/files/${m.still}`, muted: true, loop: true, playsInline: true, autoplay: still() ? undefined : true, controls: still() ? true : undefined, 'aria-label': m.alt }) : m.type === 'image' ? h('img', { src: `/files/${m.value}`, alt: m.alt }) : m.type === 'text' ? h('blockquote', null, m.value.slice(0, 300)) : h('a.row', { href: m.type === 'youtube' ? `https://www.youtube.com/watch?v=${m.value}` : m.value, target: '_blank', rel: 'noopener noreferrer' }, icon(m.type === 'youtube' ? 'video' : 'link'), h('span.grow', null, m.type === 'youtube' ? 'The film on YouTube' : m.value.replace(/^https:\/\//, '').slice(0, 60))),
  h('figcaption', null, h('small', null, m.type === 'loop' ? `Plays by itself, ${m.secs} seconds. ${m.alt}` : m.alt), !['revealed', 'closed'].includes(t.page) && h('button.icon', { 'aria-label': `Take away: ${m.alt}`, 'data-f': `un${t.id}${n}`, onclick: press(act(ctx, 'unshow', t, { n })) }, icon('close')))))); };
/** The count, as two rows of blocks that grow towards each other. */
function votes(t) {
  const v = t.site?.votes, n = v ? v.A + v.B + v.tie : 0;
  if (!two(t) || t.site?.onSite == null) return null;
  if (!n) return h('p.muted', null, 'Nobody has voted yet. Votes arrive with the mail from your site.');
  const w = (k) => Math.round((v[k] / n) * 100);
  return h('div.ballot', null, h('div.votebar', { role: 'img', 'aria-label': `A ${v.A}, B ${v.B}, tie ${v.tie}` }, ['A', 'tie', 'B'].filter((k) => v[k]).map((k) => h('i', { class: k, vars: { '--w': String(v[k]) } }))), h('div.l', null, h('b', null, `A ${nf(v.A)}`, h('small', null, ` ${w('A')}%`)), v.tie > 0 && h('small', null, `${plural(v.tie, 'tie')}`), h('b', null, h('small', null, `${w('B')}% `), `${nf(v.B)} B`)));
}
function ended(ctx, t) {
  const v = t.site?.votes, win = v && two(t) ? (v.A === v.B ? 'It was a tie' : `${t.runs.find((r) => r.letter === (v.A > v.B ? 'A' : 'B')).name} won, ${nf(Math.max(v.A, v.B))} to ${nf(Math.min(v.A, v.B))}`) : t.runs.map((r) => r.name).join(' and ');
  return h('li.said', { 'data-row': `mt:${t.id}` }, h('i.sq.done'), h('div.grow', null, h('b', null, t.title), h('small', null, `${win}. ${ago(t.site.publishedAt ?? t.updated_at)}`)), t.site.url && h('a.btn.quiet', { href: t.site.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open the page', icon('out')));
}

/* ---- filling one in ---- */
const F = ['title', 'prompt', 'question', 'minutes', 'a', 'b', 'where', 'credit'], key = (t, n) => `mt:${t.id}:${n}`;
/** Which two a form begins with: the ones it had, else the first two. Nobody, if it was one alone. */
const begins = (d, t) => { const ms = models(d), had = t.runs.map((r) => ms.find((m) => m.agent === r.agent && m.model === r.model) ?? ms.find((m) => m.name === r.name) ?? null); return t.runs.length ? [had[0] ?? ms[0], t.runs.length > 1 ? had[1] ?? ms.find((m) => m !== had[0]) : null] : [ms[0], ms[1]]; };
const forgetDraft = (t) => forget(...F.map((n) => key(t, n)));
const idOf = (m) => `${m.agent}|${m.model}|${m.name}`;
/** Where it can run. The project a test was filled in with comes first, so that nothing jumps. */
function spots(ctx, t) {
  const m = (ctx.S.data.tests.machines ?? []).filter((x) => x.signedIn), ps = ctx.S.data.tests.projects ?? [], free = m.map((x) => ({ machine: x.id, id: '', title: m.length > 1 ? `${NO}, on ${x.label}` : NO }));
  const l = [...free, ...ps.map((p) => ({ ...p, title: `A copy of ${p.title}${m.length > 1 ? `, on ${m.find((x) => x.id === p.machine)?.label ?? 'another machine'}` : ''}` }))];
  return t.machine ? l.sort((x, y) => (y.machine === t.machine && y.id === (t.t3_project ?? '')) - (x.machine === t.machine && x.id === (t.t3_project ?? ''))) : l;
}
function draft(ctx, t) {
  const need = [!t.prompt && 'what to make', !t.runs.length && 'the models', !t.machine && 'where it runs'].filter(Boolean);
  return h('li.said', { 'data-row': `mt:${t.id}` }, h('i.sq.off'), h('div.grow', null, h('b', null, t.title), h('small', null, [t.asked && `Asked by ${t.asked.name}`, t.runs.map((r) => r.name).join(' and '), need.length ? `Still open: ${need.join(', ')}` : 'Ready to start'].filter(Boolean).join('. ')), t.error && h('p.note', null, t.error), h('div.acts', null, btn(need.length ? 'Fill it in' : 'Open', () => fill(ctx, t), { main: !need.length, f: `fi${t.id}` }), bin(ctx, t))));
}
function fill(ctx, was) {
  const k = (n) => key(was, n), ps = spots(ctx, was);
  if (!ps.length) return toast('Connect T3 Code first. Your models run there.', true);
  const body = h('div.sitebox'), form = h('form.pad', { onsubmit: press(() => save(true)) }, body);
  let close = () => undefined, made = was.id === 'new' ? null : was.id;
  const now = () => all(ctx.S.data).find((x) => x.id === made) ?? was;
  async function save(go) {
    // Read before the first wait, and not again after it.
    const before = snap(F.map(k)), said = Object.fromEntries(F.map((n) => [n, typed(k(n), null)])), of = (n, v) => said[n] ?? v, at = chosen(k('where'), ps, true);
    if (!made) { made = (await api('tests/make', { title: of('title', '') })).id; await ctx.load('tests'); }
    const t = now(), ms = models(ctx.S.data), first = begins(ctx.S.data, was), model = (n) => ms.find((m) => idOf(m) === said[n]);
    const a = model('a') ?? first[0], b = said.b === 'none' ? null : model('b') ?? first[1];
    let r;
    try {
      r = await api('tests/edit', { id: t.id, rev: t.rev, title: of('title', t.title) || t.title, prompt: of('prompt', t.prompt), question: of('question', t.question) || t.question, minutes: Number(of('minutes', t.minutes)), machine: at.machine, t3Project: at.id, ...(a ? { models: [a, b].filter(Boolean) } : {}), ...(of('credit', true) === false ? { credit: false } : {}) });
      if (go) r = await api('tests/start', { id: r.id, rev: r.rev });
    } catch (e) { await ctx.load('tests'); throw e; }
    void ctx.load('tests');
    sent(before, close);
    toast(go ? 'It is under way. The first one works now.' : 'Kept for later.');
  }
  const pick = (n, i) => { const ms = models(ctx.S.data), at = begins(ctx.S.data, was)[i]; return h('select', { keep: k(n), value: at ? idOf(at) : 'none', 'aria-label': i ? 'Against' : 'One of them' }, ms.map((m) => h('option', { value: idOf(m) }, m.name)), i > 0 && h('option', { value: 'none' }, 'Nobody. Only show what it can do')); };
  const draw = () => paint(body, h('h2', null, 'A model test'), h('p.muted', null, 'Two agents, one after the other. Each gets only the words in the big box, and nobody helps.'),
    was.said && h('div.sitebox', null, h('small', null, `What ${was.said.handle ? `@${was.said.handle}` : 'somebody'} asked for. The models do not see it.`), h('blockquote.lines', null, was.said.text)),
    field('Its name', h('input', { keep: k('title'), value: was.title === 'A new test' ? '' : was.title, placeholder: 'A clock made of words', required: true, maxLength: 90 }), 'Strangers see it. Name no model in it.'),
    field('What should they make?', h('textarea', { keep: k('prompt'), value: was.prompt, rows: 7, required: true, maxLength: 20_000, placeholder: 'Make one web page: a clock that says the time in words …' }), 'The whole prompt, word for word. It stands on the page.'),
    field('What people are asked', h('input', { keep: k('question'), value: was.question, maxLength: 160 })),
    models(ctx.S.data).length ? h('div.two', null, field('One of them', pick('a', 0)), field('Against', pick('b', 1))) : h('div.note', null, h('span.grow', null, 'Choose your models once. Then you only pick two of them.')),
    h('div.acts', null, btn(models(ctx.S.data).length ? 'Change your models' : 'Choose your models', () => modelsDialog(ctx, draw), { quiet: models(ctx.S.data).length > 0, main: !models(ctx.S.data).length, f: 'chm' })),
    h('div.two', null, field('Where', places(k('where'), ps)), field('Minutes at most, for each', h('input', { keep: k('minutes'), type: 'number', min: 5, max: 240, value: String(was.minutes), required: true }))),
    was.asked && h('label.toggle', null, h('span', null, h('b', null, `Name ${was.asked.name} on the page`), h('small', null, 'They gave this name with their wish')), h('input', { type: 'checkbox', role: 'switch', keep: k('credit'), checked: true }), h('i')),
    h('div.acts', null, h('button.btn.main', { type: 'submit', disabled: !models(ctx.S.data).length }, 'Start the test'), btn('Keep it for later', press(() => save(false)), { f: 'keepdraft' })),
    h('small.muted', null, 'It uses the plans of both agents, for up to the time you give them. Nothing goes to your website by itself.'));
  draw();
  open((c) => ((close = c), form), { label: 'A model test' });
}

/* ---- the models ---- */
function yours(ctx) {
  const l = models(ctx.S.data);
  return h('section.card', null, h('header', null, h('h3', null, 'Your models'), l.length > 0 && h('small.muted', null, 'They test and they guess')), l.length ? h('div.chips', null, l.map((m) => chip(m.name))) : h('p', null, 'Choose who runs against whom.'), h('div.acts', null, btn(l.length ? 'Change them' : 'Choose them', () => modelsDialog(ctx), { f: 'models' })));
}
/** "claude-opus-5-6" is read as "Opus 5.6". The owner can say it differently. */
export const nice = (id) => id.replace(/^claude-/, '').replace(/\[.*$/, '').split('-').reduce((a, x) => (/^\d+$/.test(x) && /^\d/.test(a.at(-1) ?? '') ? [...a.slice(0, -1), `${a.at(-1)}.${x}`] : [...a, x]), []).map((x) => (/^(gpt|glm)$/i.test(x) ? x.toUpperCase() : x[0]?.toUpperCase() + x.slice(1))).join(' ').trim();
export function modelsDialog(ctx, done) {
  const body = h('div.pad'), K = ['cm:m', 'cm:n'];
  let can = null, bad = '';
  const list = () => ctx.S.me.settings.contenders ?? models(ctx.S.data);
  const save = async (l) => { ctx.S.me.settings = await api('settings/set', { patch: { contenders: l } }); await ctx.load('tests', 'learn'); draw(); };
  const draw = () => {
    const l = list(), left = (can ?? []).filter((x) => !l.some((m) => m.agent === x.agent && m.model === x.model)), at = left.find((x) => `${x.agent}|${x.model}` === typed('cm:m', null)) ?? left[0];
    paint(body, h('h2', null, 'Your models'), h('p.muted', null, 'They run against each other in tests, and guess dates on your board. Six at most.'),
      h('ul.rows', null, l.map((m, i) => h('li.said', null, h('i.sq.done'), h('div.grow', null, h('b', null, m.name), h('small', null, `${m.model}, with ${can?.find((x) => x.agent === m.agent)?.who ?? m.agent}`)), btn('Take out', press(() => save(l.filter((_, j) => j !== i))), { quiet: true, f: `out${i}` })))),
      !can ? h('p.muted', null, bad || 'Asking T3 Code which models you have') : left.length && l.length < 6 ? h('form.sitebox', { onsubmit: press(async () => { const was = snap(K); await save([...l, { name: typed('cm:n', '').trim() || nice(at.model), agent: at.agent, model: at.model }]); was.forget(); draw(); }) },
        h('div.two', null, field('Add one', h('select', { keep: 'cm:m', value: at ? `${at.agent}|${at.model}` : '', onchange: () => { forget('cm:n'); draw(); } }, left.map((x) => h('option', { value: `${x.agent}|${x.model}` }, `${x.model} (${x.who})`)))), field('The name people read', h('input', { keep: 'cm:n', placeholder: nice(at.model), maxLength: 40 }))), h('div.acts', null, h('button.btn', { type: 'submit' }, 'Add it'))) : null,
      h('div.acts', null, btn('Done', () => dlg.close(), { main: true })));
  };
  draw();
  const dlg = open(() => body, { label: 'Your models', onclose: () => { forget(...K); done?.(); } });
  void (async () => {
    const m = (ctx.S.data.tests?.machines ?? ctx.S.data.make?.machines ?? []).filter((x) => x.signedIn), got = new Map();
    for (const x of m) for (const a of await api(`agents?machine=${encodeURIComponent(x.id)}`).catch((e) => { bad = e.message; return []; })) for (const model of a.models) got.set(`${a.agent}|${model}`, { agent: a.agent, who: a.name, model });
    if (!m.length) bad = 'Connect T3 Code first. Your models run there.';
    can = got.size ? [...got.values()] : null;
    draw();
  })();
}
/** What visitors of the website wish for. */
function wishes(ctx) {
  const l = (ctx.S.data.hear?.heard ?? []).filter((x) => x.status === 'new' && x.topic === 'model test');
  return l.length > 0 && h('section.card', null, h('h3', null, 'People ask for'), h('ul.rows', null, l.slice(0, 5).map((x) => h('li.said', { 'data-row': `mw:${x.id}` }, h('i.sq.need'), h('div.grow', null, h('b', null, `“${x.text.split('\n')[0].slice(0, 120)}”`), h('small', null, `${x.handle ? `@${x.handle}` : 'A visitor'}, ${ago(x.at)}`), h('div.acts', null, btn('Make it a test', fromWish(ctx, x), { f: `mk${x.id}` })))))));
}

/* ---- words and pictures ---- */
function words(ctx, t) {
  const k = (n) => `mw:${t.id}:${n}`, L = t.runs.map((r) => r.letter), keys = ['title', 'question', 'notes', ...L.flatMap((l) => [`s${l}`, `w${l}`, `t${l}`])].map(k);
  open((close) => h('form.pad', { onsubmit: press(async () => {
    const was = snap(keys), of = (n, v) => typed(k(n), v);
    const w = Object.fromEntries(L.map((l) => [l, { summary: of(`s${l}`, t.words[l]?.summary ?? ''), wrong: of(`w${l}`, (t.words[l]?.wrong ?? []).join('\n')) }])), tokens = Object.fromEntries(t.runs.map((r) => { const v = of(`t${r.letter}`, r.tokens ?? ''); return [r.letter, v === '' ? null : Number(v)]; }));
    // The version is the one these boxes were filled from. If it is another one by now, the window opens again on that, with everything that was typed still in it.
    try { await api('tests/edit', { id: t.id, rev: t.rev, title: of('title', t.title), question: of('question', t.question), notes: of('notes', t.notes.join('\n')), words: w, tokens }); } catch (e) { if (e.status === 409) { await ctx.load('tests'); const n = all(ctx.S.data).find((x) => x.id === t.id); if (n && n.rev !== t.rev) { close(); words(ctx, n); } } throw e; }
    sent(was, close);
    await ctx.load('tests', 'site');
  }, 'Saved') }, h('h2', null, 'The words'), h('p.muted', null, two(t) ? 'Name no model. People vote before they know.' : ''),
  field('Its name', h('input', { keep: k('title'), value: t.title, required: true, maxLength: 90 })), field('What people are asked', h('input', { keep: k('question'), value: t.question, required: true, maxLength: 160 })),
  t.runs.map((r) => h('fieldset.vsbox', null, h('legend', null, h('b.letter', null, r.letter), ` ${r.name}`), field('What it made', h('textarea', { keep: k(`s${r.letter}`), value: t.words[r.letter]?.summary ?? '', rows: 3, required: true, maxLength: 400 })), field('What went wrong, one on each line', h('textarea', { keep: k(`w${r.letter}`), value: (t.words[r.letter]?.wrong ?? []).join('\n'), rows: 2 })), field('Tokens it wrote (optional)', h('input', { keep: k(`t${r.letter}`), type: 'number', min: 0, step: 1, value: r.tokens === null ? '' : String(r.tokens) }), 'T3 Code does not say. If you do not know, the page shows nothing.'))),
  field('Anything else people should know', h('textarea', { keep: k('notes'), value: t.notes.join('\n'), rows: 2 })),
  h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Save'), btn('Cancel', () => { forget(...keys); close(); }, { quiet: true }))), { label: 'The words' });
}
/** A few seconds of the film, cut here and without sound. The whole film can stay on YouTube. */
const SHAPES = [['all', 'The whole picture', null], ['4:5', 'Upright, 4:5', { w: 576, h: 720 }], ['1:2', 'Narrow, 1:2', { w: 360, h: 720 }], ['1:1', 'Square', { w: 720, h: 720 }]];
function loopDialog(ctx, t, on) {
  const wish = ctx.S.data.site?.site?.loops?.[on] ?? null, shapes = [...(wish ? [['site', `As your website wants it, ${wish.w} × ${wish.h}`, wish]] : []), ...SHAPES], frame = h('i'), slide = h('input', { type: 'range', min: 0, max: 100, value: '50', oninput: () => lay() }), middle = field('Its middle', slide, 'Everything outside of the frame is left out. Keep what matters away from the edges.'), pick = h('select', { value: shapes[0][0], onchange: () => lay() }, shapes.map(([v, n]) => h('option', { value: v }, n)));
  const shape = () => shapes.find(([v]) => v === pick.value)?.[2] ?? null;
  /** The frame lies over the film where it will be cut. */
  const lay = () => { const { videoWidth: w, videoHeight: v } = film; if (!w) return; const p = piece(w, v, shape(), Number(slide.value) / 100), pc = (n, of) => `${((n / of) * 100).toFixed(2)}%`; frame.hidden = !p.moves; middle.hidden = !p.moves; for (const [n, x] of [['--x', pc(p.x, w)], ['--y', pc(p.y, v)], ['--w', pc(p.w, w)], ['--h', pc(p.h, v)]]) frame.style.setProperty(n, x); };
  const k = `ml:${t.id}:${on}`, film = h('video', { controls: true, muted: true, playsInline: true, hidden: true }), said = h('small.muted', { role: 'status' }), go = h('button.btn.main', { type: 'submit', disabled: true }, 'Make the loop');
  let url = null;
  const left = new AbortController(), box = h('input', { type: 'file', accept: 'video/*', required: true, 'data-f': 'film', onchange: (e) => { free(); const f = e.target.files?.[0]; go.disabled = true; film.hidden = true; said.textContent = f ? 'Opening it' : ''; if (f) film.src = url = URL.createObjectURL(f); } });
  const free = () => { if (url) URL.revokeObjectURL(url); url = null; };
  film.addEventListener('loadeddata', () => { film.hidden = false; go.disabled = false; lay(); said.textContent = `Let the film stand where the loop should begin. It takes the next ${SECS} seconds, without sound.`; });
  film.addEventListener('error', () => { if (!url) return; go.disabled = true; film.hidden = true; said.textContent = 'This browser cannot play that film. Save it as MP4 first.'; });
  open((close) => h('form.pad', { onsubmit: press(async () => {
    const was = snap([k]), alt = typed(k, '').trim();
    const hold = (yes) => { go.disabled = slide.disabled = pick.disabled = box.disabled = yes; film.controls = !yes; };
    let step = -1, gone = false;
    hold(true);
    try {
      // Read aloud by a screen reader, so it is said in quarters.
      const r = await cut(film, { shape: shape(), middle: Number(slide.value) / 100 }, (n) => { const q = Math.floor(n * 4) * 25; if (q !== step) said.textContent = `Making it: ${(step = q)}%. Keep this window in front.`; }, left.signal);
      said.textContent = 'Taking it in';
      const now = all(ctx.S.data).find((x) => x.id === t.id) ?? t, body = { id: t.id, rev: now.rev, on, alt, film: await as64(r.film), still: await as64(r.still) };
      left.signal.throwIfAborted();
      gone = true;
      await api('tests/loop', body);
    } catch (e) {
      // The window was closed before anything was sent. There is nothing to say.
      if (left.signal.aborted && !gone) return false;
      said.textContent = 'Nothing was kept.';
      if (e.status === 409) await ctx.load('tests');
      throw e;
    } finally { hold(false); }
    sent(was, close);
    await ctx.load('tests', 'site');
    return true;
  }, (kept) => (kept ? 'It plays by itself on the page' : '')) }, h('h2', null, `A loop of what ${on} made`), h('p.muted', null, `Your website can play it by itself${two(t) ? ', beside the other one' : ''}. The film must not show the name of the model.`),
  ctx.S.data.site?.site && !ctx.S.data.site.site.loops && h('p.note', null, 'Your website has not said that it plays loops. Show a picture or a link as well, or look at the preview before you publish.'),
  field('The film', box, 'It stays on this computer. Only the few seconds go to your Square.'),
  h('div.loopfilm', null, h('div', null, film, frame)), said, field('Its cut', pick), middle, field('What it shows, in a few words', h('input', { keep: k, required: true, maxLength: 200, placeholder: 'Six lines of letters, and the time lights up' }), 'For people who cannot see it.'),
  h('div.acts', null, go, btn('Cancel', () => { forget(k); close(); }, { quiet: true }))), { label: 'A loop', onclose: () => { left.abort(); film.pause?.(); free(); } });
}
/** Made smaller here if it is large, turned as the camera was held, and drawn again, so nothing the camera or a program wrote into the file goes along. */
async function shrink(file) {
  const b = await createImageBitmap(file, { imageOrientation: 'from-image' }), f = Math.min(1, 1920 / Math.max(b.width, b.height)), c = h('canvas');
  c.width = Math.round(b.width * f);
  c.height = Math.round(b.height * f);
  c.getContext('2d').drawImage(b, 0, 0, c.width, c.height);
  const as = (type, q) => new Promise((ok) => c.toBlob(ok, type, q)), p = await as('image/png');
  return p.size < 4e6 ? p : as('image/jpeg', 0.88);
}
function showDialog(ctx, t, on) {
  const k = (n) => `ms:${t.id}:${on}:${n}`, keys = ['v', 'a'].map(k);
  let file = null;
  open((close) => h('form.pad', { onsubmit: press(async () => {
    const was = snap(keys), now = all(ctx.S.data).find((x) => x.id === t.id) ?? t, alt = typed(k('a'), '').trim(), value = typed(k('v'), '').trim(), its = file;
    if (its) {
      const pic = await shrink(its).catch(() => { throw new Error('That file is not a picture.'); }), r = await fetch(`/api/upload?for=${encodeURIComponent(t.id)}&role=picture&on=${on}&rev=${now.rev}&alt=${encodeURIComponent(alt)}`, { method: 'POST', headers: { 'content-type': pic.type }, body: pic }), j = await r.json().catch(() => ({}));
      if (!r.ok) { if (r.status === 409) await ctx.load('tests'); throw new Error(j.error ?? 'It did not arrive.'); }
    } else await api('tests/show', { id: t.id, rev: now.rev, on, value, alt });
    // Another picture was chosen meanwhile: it stays, like words do.
    if (file === its) { file = null; sent(was, close); } else toast('Sent. The picture you chose since then is still here.');
    await ctx.load('tests', 'site');
  }) }, h('h2', null, on === 'both' ? 'Both together' : `What ${on} made`), h('p.muted', null, on === 'both' ? 'One film or picture with both side by side.' : 'A film goes to YouTube first, and its link comes here. Its title there must not name the model.'),
  field('A link, or words', h('textarea', { keep: k('v'), rows: 3, placeholder: 'https://youtu.be/…' })), field('Or a picture', h('input', { type: 'file', accept: 'image/*', 'data-f': 'pic', onchange: (e) => { file = e.target.files?.[0] ?? null; } }), 'Names and places that a camera or a program wrote into the file are taken out.'),
  field('What it shows, in a few words', h('input', { keep: k('a'), required: true, maxLength: 200, placeholder: 'The page with three buttons' }), 'For people who cannot see it.'),
  h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Add it'), btn('Cancel', () => { forget(...keys); close(); }, { quiet: true }))), { label: 'What it made' });
}
