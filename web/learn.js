// Learn: guesses against results, goals, and what still says an old value.
import { ago, api, btn, chip, day, field, h, icon, nf, open, plural, press, sent, snap, toast, typed, word } from './ui.js';
import { ymd } from './bank.js';
import { waiting } from './loop.js';
import { show as showPage } from './site.js';
import { modelsDialog } from './tests.js';

/** How many settled calls are shown. */
let shown = 12;
export const query = () => `older=${Math.max(60, shown)}`;
const UNITS = ['views', 'sign-ups', 'likes', 'replies', 'days', 'dollars', 'hours', 'other'];
export function lights(d) {
  const l = d.learn;
  if (!l) return [];
  return [...l.ripple.map((r) => ({ state: 'need', title: `${r.subject} changed. Something still says ${r.from ?? 'the old one'}` })), ...l.calls.filter((c) => c.status !== 'draft').map((c) => ({ state: c.status === 'due' ? 'need' : c.status === 'open' ? 'run' : 'done', title: c.status === 'closed' ? `${c.what}: ${c.unit === 'date' ? onDay(c.result) : `${nf(c.result)} ${c.unit}`}` : `${c.what}: waiting for the result` })), ...(d.bank?.lessons ?? []).map((f) => ({ state: 'done', title: f.statement }))]
    .sort((a, b) => 'nrd'.indexOf(a.state[0]) - 'nrd'.indexOf(b.state[0]));
}
export function headline(d, need) {
  const best = d.learn?.scores[0], closed = d.learn?.closedTotal ?? 0;
  return [best && closed >= 5 ? `${best.mine ? 'You are' : `${best.who} is`} the best at guessing.` : closed ? `${plural(closed, 'result')} so far.` : 'Guess first. Then find out.', need ? `${word(need)} ${need === 1 ? 'thing needs' : 'things need'} you.` : closed && closed < 5 ? 'Too few to trust anyone yet.' : ''];
}
export function panel(ctx) {
  const l = ctx.S.data.learn, live = l.calls.filter((c) => (c.status === 'open' || c.status === 'due') && c.unit !== 'date'), done = l.calls.filter((c) => c.status === 'closed' && c.unit !== 'date'), total = (l.closedTotal ?? done.length) - l.calls.filter((c) => c.status === 'closed' && c.unit === 'date').length;
  return [
    waiting(ctx),
    l.ripple.map((r) => h('section.card.alert', null, h('h2', null, `${r.subject} changed${r.from ? ` from ${r.from}` : ''} to ${r.to}`), h('p', null, [r.tasks.length && `${plural(r.tasks.length, 'open task')} ${r.tasks.length === 1 ? 'was' : 'were'} told the old one`, r.pieces.length && `${plural(r.pieces.length, 'draft or post', 'drafts and posts')} still ${r.pieces.length === 1 ? 'says' : 'say'} it`].filter(Boolean).join('. '), '.'),
      h('ul.rows', null, r.tasks.map((t) => h('li.said', null, h('i.sq.need'), h('span.grow', null, h('b', null, t.title), h('small', null, t.told ? `It was told ${t.told}` : 'A task that was given the old value')))), r.pieces.map((p) => h('li.said', null, h('i.sq.need'), h('span.grow', null, h('b', null, p.title), h('small', null, `Says ${p.says}. ${p.status === 'posted' ? 'Already posted, so only you can change it there' : 'A draft'}`)), p.posted_url && h('a.btn.quiet', { href: p.posted_url, target: '_blank', rel: 'noopener noreferrer' }, 'Open', icon('out'))))),
      h('div.acts', null, r.tasks.length ? btn(`Tell ${r.tasks.length === 1 ? 'that task' : 'those tasks'}`, press(async () => { const x = await api('ripple/tell', { id: r.fact }); toast(x.failed ? `${x.told} told, ${x.failed} could not be reached` : 'Told. They check their own work.', !!x.failed); await ctx.load('learn'); }), { main: true, f: `tell${r.fact}` }) : null, btn('It is fine as it is', press(() => api('ripple/done', { id: r.fact })), { quiet: true, f: `fine${r.fact}` })))),
    l.goals.length ? h('section.card', null, l.goals.map((g) => goal(ctx, g, l.account))) : null,
    h('section', null, h('header.sec', null, h('h3', null, 'Whose guess to trust'), btn('Make a call', () => callDialog(ctx), { icon: 'plus' })), l.scores.length ? board(l.scores, total) : h('p.muted', null, 'Before you post or start something, guess how it will go. Your agents and your bot guess too. The result decides who to listen to.')),
    l.stops.map((s) => h('p.note', null, h('b', null, `Stop doing this? `), `The last two in “${s.family}” came in at less than half your guess: ${s.last.map((x) => `${x.what} (${nf(x.guess)} guessed, ${nf(x.result)} got)`).join(', ')}.`)),
    live.length ? [h('h3', null, 'Waiting for the result'), h('ul.rows', null, live.map((c) => callRow(ctx, c)))] : null,
    done.length ? [h('h3', null, 'Settled'), h('div.results', null, done.slice(0, shown).map(result)), total > shown && btn(`Show more. ${plural(total - shown, 'older result')}`, () => { shown += 40; void ctx.load('learn'); }, { quiet: true, f: 'moreresults' })] : null,
    ctx.S.me.settings.more !== false && market(ctx, l),
    l.patterns.length ? [h('h3', null, 'What seems to work'), h('ul.plain', null, l.patterns.map((p) => h('li', null, p.text, h('small', null, ` ${plural(p.n, 'post')}, so take it as a hint`))))] : null,
  ];
}
/* ---- Beat the Market: when will it come out? ---- */
const DAY = 86_400_000, onDay = (v) => day(v * DAY + DAY / 2), isoDay = (v) => new Date(v * DAY).toISOString().slice(0, 10);
function market(ctx, l) {
  const all = l.calls.filter((c) => c.unit === 'date'), live = all.filter((c) => c.status !== 'closed'), done = all.filter((c) => c.status === 'closed'), site = ctx.S.data.site, page = site?.items?.find((i) => i.kind === 'board');
  if (!all.length) return h('section', null, h('header.sec', null, h('h3', null, 'Beat the Market'), btn('Guess a day', () => dayDialog(ctx), { icon: 'plus', f: 'guessday' })), h('p.muted', null, 'When will the next model come out? You and your models each lock in a day. The result decides who knows best.'));
  const put = press(async () => { try { await api('learn/site', { seen: l.board }); } catch (e) { if (e.status === 409) await ctx.load('learn'); throw e; } await showPage(ctx, 'board'); }), shown = all.some((c) => c.shown);
  return h('section', null, h('header.sec', null, h('h3', null, 'Beat the Market'), btn('Guess a day', () => dayDialog(ctx), { icon: 'plus', f: 'guessday' })),
    l.days?.length > 0 && h('div.board', null, l.days.map((s, i) => h('div', { class: i ? '' : 'top1' }, h('b', null, s.who), h('span.grow', null, s.off === 0 ? 'usually right on the day' : `usually ${plural(s.off, 'day')} off`), h('small', null, plural(s.n, 'guess', 'guesses'))))),
    h('ul.rows', null, live.map((c) => dayRow(ctx, c, l))), done.length > 0 && h('div.results', null, done.slice(0, 6).map((c) => timeline(c))),
    (shown || page) && site?.site && h('div.acts', null, !page ? btn('Put the board on your website', put, { f: 'boardsite' }) : site.board ? btn('Take the new board to your website', put, { main: true, f: 'boardsite' }) : btn('Its page', () => showPage(ctx, 'board'), { quiet: true, f: 'boardsite' })));
}
/** Every guess on one line from today on, and the day it happened once that is known. */
function timeline(c) {
  const today = Math.floor(Date.now() / DAY), end = c.status === 'closed', all = [...c.guesses.map((g) => g.value), end ? c.result : today], lo = Math.min(...all), hi = Math.max(...all, lo + 1), at = (v) => 4 + (92 * (v - lo)) / (hi - lo), taken = [], labels = new Set();
  for (const g of [...c.guesses].sort((a, b) => b.mine - a.mine)) if (taken.every((x) => Math.abs(x - at(g.value)) > 12)) { labels.add(g); taken.push(at(g.value)); }
  const said = c.guesses.map((g) => `${g.who} ${onDay(g.value)}${end ? `, ${plural(Math.abs(g.value - c.result), 'day')} off` : ''}`);
  return h('div.result', { role: 'img', 'aria-label': `${c.what}. ${end ? `It happened on ${onDay(c.result)}. ` : ''}${said.join('. ')}` }, end && h('div.l', null, h('b', null, c.what), h('span.num', null, onDay(c.result))),
    h('div.line', null, c.guesses.map((g) => h('i', { title: `${g.who}: ${onDay(g.value)}`, vars: { left: `${at(g.value)}%` }, class: g.mine ? 'you' : '' }, labels.has(g) && h('span', null, g.who))), h('em', { vars: { left: `${at(end ? c.result : today)}%` }, title: end ? `It happened on ${onDay(c.result)}` : 'Today' })), h('small', null, said.join('. ')));
}
function dayRow(ctx, c, l) {
  const due = c.status === 'due', k = `cl:${c.id}`, mine = c.guesses.some((g) => g.mine), left = c.asked.filter((a) => !c.guesses.some((g) => g.who === a.name)), going = left.filter((a) => a.status === 'running'), bad = left.find((a) => a.status === 'failed');
  return h('li.said', { 'data-row': `dy:${c.id}`, 'data-ask': due }, h('i.sq', { class: due ? 'need' : 'run' }), h('div.grow', null, h('b', null, c.what), h('small', null, due ? 'Guesses are closed. Has it come out?' : `Guesses close ${ago(c.closes_at)}`), c.guesses.length > 0 && timeline(c),
    c.guesses.some((g) => g.because) && h('ul.plainlist', null, c.guesses.filter((g) => g.because).map((g) => h('li', null, h('b', null, `${g.who}: `), g.because))),
    going.length > 0 && h('p.muted', null, `${going.map((a) => a.name).join(' and ')} ${going.length === 1 ? 'is' : 'are'} thinking`), bad && h('p.badtext', null, `${bad.name} did not answer: ${bad.error}`),
    !mine && !due && h('form.inline', { onsubmit: press(async () => { const was = snap([`${k}g`]); await api('learn/guess', { id: c.id, value: typed(`${k}g`) }); was.forget(); await ctx.load('learn'); }, 'Locked') }, h('input', { keep: `${k}g`, type: 'date', 'aria-label': 'Your day', required: true }), h('button.btn', { type: 'submit' }, 'Lock it')),
    h('form.inline', { onsubmit: press(async () => { const was = snap([k]); await api('learn/close', { id: c.id, result: typed(k) }); was.forget(); await ctx.load('learn', 'site'); }, 'Settled') }, h('input', { keep: k, type: 'date', max: isoDay(Math.floor(Date.now() / DAY)), 'aria-label': `The day of ${c.what}`, required: true }), h('button.btn', { type: 'submit' }, 'It came out')),
    h('div.acts', null, !due && (left.length > going.length || !l.models?.length) && btn(bad ? 'Ask again' : 'Ask your models', press(async () => { if (!l.models?.length) return modelsDialog(ctx); await api('learn/ask', { id: c.id }); await ctx.load('learn'); }), { main: !c.guesses.some((g) => !g.mine), f: `ask${c.id}` }),
      btn(c.shown ? 'On the board' : 'Not on the board', press(async () => { await api('learn/show', { id: c.id, shown: !c.shown }); await ctx.load('learn', 'site'); }, c.shown ? 'It is off the board. Your website shows that after you publish it.' : 'It is on the board. Your website shows it after you publish it.'), { quiet: true, icon: c.shown ? 'check' : undefined, f: `shw${c.id}` }), due && btn('Let it go', press(async () => { await api('learn/drop', { id: c.id }); await ctx.load('learn'); }), { quiet: true, f: `ld${c.id}` }))));
}
function dayDialog(ctx) {
  const all = ['d:w', 'd:m', 'd:c', 'd:b', 'd:p', 'd:s'], soon = ymd(Date.now() + 60 * DAY), web = !!ctx.S.data.site?.site;
  open((close) => h('form.pad', { onsubmit: press(async () => { const was = snap(all), show = typed('d:s', web); const c = await api('learn/call', { what: typed('d:w'), unit: 'date', closesAt: new Date(`${typed('d:c', soon)}T20:00`).getTime(), family: 'releases', mine: typed('d:m'), because: typed('d:b'), shown: show, market: typed('d:p') }); sent(was, close); await ctx.load('learn', 'site'); void c; }, 'Locked. Now ask your models.') },
    h('h2', null, 'When will it come out?'), h('p.muted', null, 'Your day locks when you press the button. Then your models guess, without hearing yours.'), field('What', h('input', { keep: 'd:w', required: true, maxLength: 200, placeholder: 'The next model from …' })),
    h('div.two', null, field('Your day', h('input', { keep: 'd:m', type: 'date', required: true })), field('Guesses close on', h('input', { keep: 'd:c', type: 'date', value: soon, required: true }))), field('Why', h('input', { keep: 'd:b', maxLength: 400 }), web ? 'It stands on the board, for everybody.' : undefined),
    field('The market that asks the same (optional)', h('input', { keep: 'd:p', type: 'url', placeholder: 'https://polymarket.com/event/…/…' }), 'The page of one market on Polymarket. Its odds then stand beside your board.'),
    h('label.toggle', null, h('span', null, h('b', null, 'Show it on the board on your website'), h('small', null, 'Only after you publish the board')), h('input', { type: 'checkbox', role: 'switch', keep: 'd:s', checked: web }), h('i')),
    h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Lock it in'), btn('Cancel', close, { quiet: true }))), { label: 'When will it come out?' });
}
function board(scores, n) {
  return h('div.board', null, scores.map((s, i) => h('div', { class: i ? '' : 'top1' }, h('b', null, s.who), h('span.grow', null, `usually ${s.timesOff.toFixed(1)} times off`), h('small', null, `${s.good} of ${s.n} close`))), n < 5 && h('small.muted', null, `Only ${plural(n, 'result')}. Too few to be sure.`));
}
/** Every guess and the result on one line, spaced so that twice too high and twice too low look the same. */
function result(c) {
  const all = [...c.guesses.map((g) => g.value), c.result], lo = Math.log(Math.min(...all) + 1), hi = Math.log(Math.max(...all) + 1), at = (v) => (hi === lo ? 50 : 4 + 92 * (Math.log(v + 1) - lo) / (hi - lo));
  // A name is left out where it would sit on top of another; pointing at the block still shows it.
  const labels = new Set(), taken = [];
  for (const g of [...c.guesses].sort((a, b) => b.mine - a.mine)) if (taken.every((x) => Math.abs(x - at(g.value)) > 8)) { labels.add(g); taken.push(at(g.value)); }
  return h('div.result', { role: 'img', 'aria-label': `${c.what}. Result ${c.result} ${c.unit}. ${c.guesses.map((g) => `${g.who} guessed ${g.value}`).join('. ')}` }, h('div.l', null, h('b', null, c.what), h('span.num', null, nf(c.result), h('small', null, c.unit))),
    h('div.line', null, c.guesses.map((g) => h('i', { title: `${g.who} guessed ${nf(g.value)}`, vars: { left: `${at(g.value)}%` }, class: g.mine ? 'you' : '' }, labels.has(g) && h('span', null, g.who.split(' ').pop()))), h('em', { vars: { left: `${at(c.result)}%` }, title: `What happened: ${nf(c.result)}` })));
}
function callRow(ctx, c) {
  const due = c.status === 'due', k = `cl:${c.id}`, mine = c.guesses.some((g) => g.mine);
  return h('li.said', null, h('i.sq', { class: due ? 'need' : 'run' }), h('div.grow', null, h('b', null, c.what), h('small', null, `${c.guesses.length ? c.guesses.map((g) => `${g.who} ${nf(g.value)}`).join(', ') : 'No guesses'} ${c.unit}. ${due ? (c.ref ? 'Nobody counted it on its second day. Type what it was then, or let it go' : 'The result is due') : `Settles ${ago(c.closes_at)}`}`),
    due || !c.ref ? h('form.inline', { onsubmit: press(async () => { const was = snap([k]); await api('learn/close', { id: c.id, result: typed(k) }); was.forget(); await ctx.load('learn'); }, 'Settled') }, h('input', { keep: k, type: 'number', min: 0, step: 'any', placeholder: `Result in ${c.unit}`, 'aria-label': `Result of ${c.what}`, required: true }), h('button.btn', { type: 'submit' }, 'Settle it'), due && btn('Let it go', press(async () => { await api('learn/drop', { id: c.id }); await ctx.load('learn'); }), { quiet: true, f: `ld${c.id}` })) : null, !mine && !c.ref ? h('form.inline', { onsubmit: press(async () => { const was = snap([`${k}g`]); await api('learn/guess', { id: c.id, value: typed(`${k}g`) }); was.forget(); await ctx.load('learn'); }, 'Locked') }, h('input', { keep: `${k}g`, type: 'number', min: 0, step: 'any', placeholder: 'Your guess', 'aria-label': 'Your guess', required: true }), h('button.btn', { type: 'submit' }, 'Lock it')) : null), due && chip('Due', 'need'));
}
function goal(ctx, g, all) {
  const key = g.name.startsWith('Verified') ? 'verified_followers' : 'home_views', s = all.filter((m) => m.name === key), k = `g:${key}`;
  return h('div.goal', null, h('div.l', null, h('span.grow', null, g.name), h('b.num', null, g.now === null ? 'No number yet' : nf(g.now)), h('small', null, `of ${nf(g.goal)}`)), h('div.bar', null, h('i', { vars: { width: `${Math.min(100, ((g.now ?? 0) / g.goal) * 100)}%` } })), s.length > 2 && spark(s, g.name), h('div.l', null, h('small.grow', null, g.at ? `Counted ${ago(g.at)}` : 'Your bot brings it, or type it'), h('form.inline.tiny', { onsubmit: press(async () => { const was = snap([k]); await api('learn/account', { name: key, value: typed(k) }); was.forget(); await ctx.load('learn'); }) }, h('input', { keep: k, type: 'number', min: 0, placeholder: 'Now', 'aria-label': `${g.name} now`, required: true }), h('button.btn', { type: 'submit' }, 'Save'))));
}
function spark(s, name) {
  const NS = 'http://www.w3.org/2000/svg', v = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path'), lo = Math.min(...s.map((m) => m.value)), hi = Math.max(...s.map((m) => m.value)), t0 = s[0].at, t1 = s.at(-1).at;
  v.setAttribute('viewBox', '0 0 300 40');
  v.setAttribute('preserveAspectRatio', 'none');
  v.setAttribute('class', 'spark');
  v.setAttribute('role', 'img');
  v.setAttribute('aria-label', `${name}: ${nf(s[0].value)} on ${day(t0)}, ${nf(s.at(-1).value)} on ${day(t1)}`);
  p.setAttribute('d', s.map((m, i) => `${i ? 'L' : 'M'}${(((m.at - t0) / Math.max(1, t1 - t0)) * 300).toFixed(1)} ${(37 - ((m.value - lo) / Math.max(1, hi - lo)) * 34).toFixed(1)}`).join(''));
  v.append(p);
  return v;
}
function callDialog(ctx) {
  const soon = ymd(Date.now() + 7 * 86_400_000), all = ['c:w', 'c:m', 'c:b', 'c:f'];
  open((close) => h('form.pad', { onsubmit: press(async () => { const was = snap(all); await api('learn/call', { what: typed('c:w'), unit: typed('c:u', 'sign-ups'), closesAt: new Date(`${typed('c:d', soon)}T20:00`).getTime(), family: typed('c:f'), mine: typed('c:m'), because: typed('c:b') }); sent(was, close); await ctx.load('learn'); }, 'Locked. Now wait and see.') }, h('h2', null, 'Make a call'), h('p.muted', null, 'Your guess locks when you press the button.'), field('What are you guessing about?', h('input', { keep: 'c:w', required: true, placeholder: 'Sign-ups in the first week' })),
    h('div.two', null, field('Your guess', h('input', { keep: 'c:m', type: 'number', min: 0, step: 'any', required: true })), field('Counted in', h('select', { keep: 'c:u', value: 'sign-ups' }, UNITS.map((u) => h('option', { value: u }, u)))), field('Settled on', h('input', { keep: 'c:d', type: 'date', value: soon })), field('What kind of thing', h('input', { keep: 'c:f', placeholder: 'launch' }), 'Two bad results in a row for one kind asks whether to stop')), field('Why', h('input', { keep: 'c:b' })), h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Lock it in'), btn('Cancel', close, { quiet: true }))), { label: 'Make a call' });
}
