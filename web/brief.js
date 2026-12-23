// The brief: everything that was read, sorted by what to do with it, for all goals at once. And the queue of what the owner approved. Nothing is tested before a press here, unless a goal says so.
import { ago, api, btn, chip, field, h, icon, open, paint, plural, press, setTyped, toast, typed, word } from './ui.js';

const DAY = 86_400_000;
const CATS = [['test', 'Test it'], ['save', 'Save to TensorBank'], ['post', 'Post about it'], ['none', 'Nothing for you']];
/** What the owner answered on this visit: which one, what became of it, and the version that came back with the answer. It stays where it was until they leave. What it says is read anew each time, so nothing is shown here that is gone from TensorBank. */
const held = new Map();
/** What the last press for several at once did: which ones and what became of each, never their words. */
let receipt = null, cat = null, all = false, allOld = false, forgot = 0, many = 0;
export const leave = () => { held.clear(); receipt = null; cat = null; all = allOld = false; many = 0; };
/** How many of what was left out the owner asked to see. Without a number the server sends what it always does. */
export const query = () => (many ? `&none=${many}` : '');
/** The next number to ask for: all of them, or a good part more when there are very many. */
export const further = (have, total) => Math.min(total, Math.max(1000, have + 500));
/** After a Forget nothing from before it stays on the screen. A receipt that is only being written keeps what happened, without a word of it. */
const swept = (l) => { if (forgot !== l.forgets) { forgot = l.forgets; held.clear(); receipt = receipt?.late ? bare(receipt) : null; } };
const bare = (r) => ({ ...r, parts: r.parts.map(([text, list]) => [text, list.map(({ why, ...x }) => x)]) });
/** Whether nothing was forgotten since. Words in an answer that was asked for before a Forget are not shown after it. */
export const since = (ctx) => { const was = ctx.S.data.loop.forgets; return () => ctx.S.data.loop.forgets === was; };
/** Whether something that was answered here is still on the page, with its way back. */
export const kept = () => held.size > 0 || !!receipt;
/** A new brief opens on whatever has something to answer. */
export const fresh = () => { cat = null; };
export const find = (l, id) => l.ideas.find((i) => i.id === id) ?? l.ended.find((i) => i.id === id);
const told = (l, lid, n) => l.looks.find((x) => x.id === lid)?.findings[n] ?? [...l.news, ...l.old].find((f) => f.lid === lid && f.n === n);
/** The version something has since the owner answered it, on whatever screen that was. */
export const answered = (id, seen) => { for (const e of held.values()) if ((e.to ?? e.id) === id) e.seen = seen; };
const shown = (e) => /^found/.test(e.checked);
/** T3 Code was asked and gave no answer that counts. Nobody can say that an agent is on it. */
export const UNSURE = 'T3 Code has not said yet whether it began. This card tells you when it has.';
/** What a press came to, said from what the server answered and never from what was hoped for. `id`: the idea it was about. */
export const went = (l, kind, r, id = r.id) => (r.state !== 'queued' ? (r.sure === false ? UNSURE : find(l, id)?.stuck ?? (kind === 'words' ? 'An agent is writing it from your real work.' : 'An agent is testing it in its own copy.')) : `In the queue. ${r.when === 'tonight' ? `It is ${kind === 'words' ? 'written' : 'tested'} tonight at ${l.hour}:00.` : r.why ?? l.blocked ? `Not now: ${r.why ?? l.blocked}` : l.on ? 'It says there what it waits for.' : 'Every night is off, so press Test now there when you like.'}`);
/** It came near something settled that was not on the screen, so it was not begun: it is in the brief, with that beside it. */
export const asks = (r) => !!r.why && r.state !== 'queued';
export const asksFirst = (why) => `It waits in the brief. You settled something about this${why ? `: ${why}` : '.'}`;
const ALREADY = { against: 'This goes against something you settled: ', near: 'You settled something about this: ' };
/** What the owner settled that an idea comes near. A yes covers every one of these, so all of them can be read here: three stand there, and one press shows the rest. `told`: what holds it, which says one of them already. */
export function settledNear(b, key, told = '') {
  const all = b ? [b.text, ...(b.more ?? [])] : [], left = all.filter((t) => !told?.endsWith(`: ${t}`)), said = left.length < all.length, [first, ...more] = left, two = said ? 1 : 2, line = (t) => h('small.also', null, `And: ${t}`);
  return !left.length ? null : h('div.note.near', null, h('p', null, h('b', null, said ? 'You settled more about this: ' : ALREADY[b.against ? 'against' : 'near']), first), more.slice(0, two).map(line),
    more.length > two && h('details', { 'data-f': `mo${key}` }, h('summary', null, h('small', null, `Show ${more.length - two} more`)), more.slice(two).map(line)));
}
export const quoted = (e) => h('blockquote', null, e.quote ? `“${e.quote}”` : 'Nothing was quoted', h('small', null, e.url ? h('a.plain', { href: e.url, target: '_blank', rel: 'noopener noreferrer' }, e.source) : e.source, ' ', chip(e.checked, shown(e) ? 'ok' : 'need')));

const news = (f) => ({ key: `${f.lid}#${f.n}`, cat: 'save', rec: f.rec, at: f.at, n: f.n, f, lid: f.lid });
/** An answered one again, from what is there now. Without words it has only its receipt. */
function again(l, { key, cat, rec, at, n, lid, id, to, back }) {
  const i = find(l, to ?? id), f = lid ? told(l, lid, n) : back ? told(l, back.lid, back.n) : null;
  return { key, cat, rec, at, n, lid, ...(i ? { i } : f ? { f } : { gone: true }) };
}
/** Everything that still waits for an answer, and what was read and led to nothing. What it recommends first, then the newest. */
function entries(l) {
  const at = new Map(l.looks.map((x) => [x.id, x.at])), sorted = (a) => a.sort((x, y) => !!y.rec - !!x.rec || y.at - x.at || x.n - y.n);
  return {
    ...Object.fromEntries(['test', 'post'].map((c) => [c, sorted(l.ideas.filter((i) => i.state === 'found' && (i.kind === 'words') === (c === 'post')).map((i) => ({ key: i.id, cat: c, rec: i.rec, at: at.get(i.look) ?? i.created_at, n: i.created_at, i })))])),
    save: sorted(l.news.map(news)),
    none: l.none.map((x, n) => ({ key: x.id, cat: 'none', at: x.at, n, x })),
  };
}
/** How many wait for an answer, by what they are. */
export function waits(l) {
  swept(l);
  const e = entries(l), n = { test: e.test.length, save: e.save.length, post: e.post.length };
  return { ...n, all: n.test + n.save + n.post, rec: e.test.filter((x) => x.rec && x.i.kind === 'build') };
}
const parts = (n) => [n.test && `${word(n.test).toLowerCase()} to test`, n.save && `${word(n.save).toLowerCase()} to save`, n.post && `${word(n.post).toLowerCase()} to post`].filter(Boolean).join(', ');
export const line = (n) => { const t = parts(n); return t && t[0].toUpperCase() + t.slice(1); };

/** Answers one item. Its place is taken first, so it does not jump away when the page is drawn again. */
const hold = (e) => held.set(e.key, { key: e.key, cat: e.cat, rec: e.rec, at: e.at, n: e.n, lid: e.lid, id: e.i?.id });
const ref = (e) => (e.i ? { id: e.i.id } : { lid: e.lid, n: e.n });
const answer = (ctx, e, path, body, said) => press(async () => {
  hold(e);
  let r;
  try {
    r = await api(`loop/${path}`, body);
    Object.assign(held.get(e.key) ?? {}, { seen: r.seen, did: path });
  } catch (x) {
    held.delete(e.key);
    throw x;
  } finally { await ctx.load('loop'); }
  if (said) toast(typeof said === 'function' ? said(r) : said);
  ctx.render();
});
/** Takes back what was just done, and only that: it sends the version that came back with it. If something changed since, that is said, and the next press is about what stands there then. */
const undo = (ctx, path, body, seen, e) => press(async () => {
  let r = {};
  try { r = await api(`loop/${path}`, { ...body, seen }); } finally {
    if (e) Object.assign(held.get(e.key) ?? {}, { seen: r.seen, did: null });
    await ctx.load('loop');
  }
});
/** The same press for several, one after the other. What could not be done stays where it is, and the receipt says which and why. */
async function each(ctx, list, path, body) {
  const done = [], not = [];
  for (const e of list) {
    hold(e);
    try {
      const r = await api(`loop/${path(e)}`, body(e));
      Object.assign(held.get(e.key) ?? {}, { seen: r.seen, did: path(e) });
      done.push({ ...ref(e), when: r.when });
    } catch (x) {
      held.delete(e.key);
      not.push({ ...ref(e), why: x.message });
    }
  }
  return { done, not };
}
/** Puts a receipt on the page. It is there before the page is drawn again, so that the keyboard finds it. */
async function report(ctx, same, parts, more) {
  receipt = { parts: parts.filter(([, list]) => list.length), more, late: true };
  await ctx.load('loop');
  swept(ctx.S.data.loop);
  if (receipt) receipt = { ...(same() ? receipt : bare(receipt)), late: false };
  ctx.render();
}
const were = (n, did) => `${word(n)} ${n === 1 ? 'was' : 'were'} ${did}`;
const outcome = ({ done, not }, did) => [[`${word(done.length)} ${did}`, done], [were(not.length, 'not'), not]];
async function several(ctx, list, path, body, did) {
  const same = since(ctx), r = await each(ctx, list, path, body);
  if (r.not.length) return report(ctx, same, outcome(r, did));
  receipt = null;
  await ctx.load('loop');
  toast(`${plural(r.done.length, 'thing')} ${did}.`);
  ctx.render();
}
/** Which ones, by what they are called now. One that is gone, or was forgotten, has no name here. */
const names = (l, list) => { const a = list.map((x) => [(x.id ? find(l, x.id)?.title : told(l, x.lid, x.n)?.says) ?? 'One of them', x.why]); return a.some(([, why]) => why) ? a : [...new Map(a).entries()]; };
const receiptNote = (ctx, l) => receipt && h('div.note.receipt', { 'data-f': 'receipt', tabindex: '-1' }, h('div.grow', null, receipt.parts.map(([text, list]) => h('p', null, h('b', null, `${text}: `), names(l, list).map(([t, why], n) => [n ? '; ' : '', t, why && h('small', null, ` (${why})`)]))), receipt.more && h('small', null, receipt.more)), h('button.icon', { 'aria-label': 'Close', 'data-f': 'receiptclose', onclick: () => { receipt = null; ctx.render(); } }, icon('close')));
/** The agent that decided this by itself. Nobody when it was the owner, also through an agent. */
export const hand = (i) => (i.by_agent && !i.by_agent.word ? i.by_agent.name : null);
/** What became of something that was answered, in a few words, and the way back. */
function became(ctx, l, e, go) {
  const was = held.get(e.key) ?? {}, { to, saved, back } = was, f = e.f, i = e.i ?? find(l, to ?? f?.idea), good = (text, more) => [h('b.good', null, icon('check'), text), more];
  if (i) return i.state === 'queued' ? good('In the queue', btn('Take it out', undo(ctx, 'unqueue', { id: i.id }, was.seen ?? i.seen, e), { quiet: true, f: `uq${e.key}` }))
    : i.state === 'no' || i.state === 'later' ? [h('span.muted', null, i.state === 'no' ? 'Skipped. The next sort knows' : 'Not now'), btn('Undo', undo(ctx, 'back', { id: i.id }, was.seen ?? i.seen, e), { quiet: true, f: `un${e.key}` })]
    : i.stuck && i.state !== 'found' ? [h('span.muted', null, i.stuck), btn('See it', () => go.idea(i.id), { quiet: true, f: `se${e.key}` })]
    : good({ trying: i.kind === 'words' ? 'Being written' : 'Being tested', ready: 'Ready. Yes or no?', building: i.kind === 'habit' ? 'Your week is running' : `${hand(i) ?? 'You'} said yes`, found: 'Back in the brief' }[i.state] ?? 'On its way', btn('See it', () => go.idea(i.id), { quiet: true, f: `se${e.key}` }));
  // One from long ago is not in the lists any more once it is answered. What was pressed here is still known.
  if (f ? f.said === 'skip' && !back : was.did === 'skip') return [h('span.muted', null, 'Skipped. The next sort knows'), btn('Undo', undo(ctx, 'skip', { id: e.lid, n: e.n, on: false }, was.seen ?? f?.seen, e), { quiet: true, f: `un${e.key}` })];
  return saved || f?.fact || (!f && was.did === 'remember') ? good('In TensorBank, not confirmed') : h('span.muted', null, 'Answered');
}
/** Where saving puts it, said before the press. A press that cannot work is not offered. */
const shelved = (ctx, l, e) => (!e.f.shelf ? btn('Save it', () => placeDialog(ctx, l, e), { main: e.rec, f: `go${e.key}`, title: 'Choose where it belongs' }) : e.f.shelf.paused ? chip(`Saving is paused for ${e.f.shelf.name}`, 'need') : btn(`Save to ${e.f.shelf.name}`, answer(ctx, e, 'remember', { id: e.lid, n: e.n, seen: e.f.seen }), { main: e.rec, f: `go${e.key}`, title: 'As something that was read, not tested. Only you can settle it, in TensorBank' }));
function item(ctx, l, e, on, go) {
  const { i, f, x } = e;
  if (e.gone) return h('li', { class: 'gone', 'data-row': e.key }, h('div.acts', null, became(ctx, l, e, go)));
  const src = i ? i.evidence : f ? [f] : [], from = i ? src[0]?.source : f ? f.source : x.from, goal = i ? i.goal : l.aims.find((a) => a.id === f?.goal)?.title, t = i?.trial ?? {}, sure = i ? i.shown : !f || shown(f);
  const skip = i ? answer(ctx, e, 'no', { id: i.id, seen: i.seen }) : f && answer(ctx, e, 'skip', { id: e.lid, n: e.n, seen: f.seen }), other = btn(x ? 'Move it' : 'Something else', () => placeDialog(ctx, l, e), { quiet: true, f: `ot${e.key}`, title: 'Put it where it belongs. The next sort learns from it' });
  const main = i?.kind === 'habit' ? btn('Start my week', answer(ctx, e, 'keep', { id: i.id, seen: i.seen }, 'Seven days from now you see what moved.'), { main: e.rec, f: `go${e.key}` })
    : i ? btn(i.kind === 'words' ? 'Draft it' : 'Queue it', i.kind === 'build' && !i.place ? () => placeDialog(ctx, l, e) : answer(ctx, e, 'queue', { id: i.id, seen: i.seen }, (r) => went(ctx.S.data.loop, i.kind, r, i.id)), { main: e.rec, f: `go${e.key}` })
    : f ? shelved(ctx, l, e) : null;
  return h('li', { class: on ? '' : 'gone', 'data-row': e.key, 'data-ask': on }, i ? h('button.takehead', { 'data-f': `th${e.key}`, onclick: () => go.idea(i.id) }, i.title) : h('b', { class: x ? 'clip' : '' }, f ? f.says : x.text || x.url),
    h('p', null, i ? i.what : f ? f.means : x.why),
    on && i?.elsewhere && h('p.note', null, h('b', null, 'T3 Code has another project in that place now. '), `It would be tested in ${i.shelf?.name ?? 'the one that is there'}.`),
    on && settledNear(i?.before, e.key),
    on && (t.error || t.note) && h('p.note', null, t.error ?? t.note),
    x ? h('small.muted', null, `From ${from === 'You' ? 'you' : from}, ${ago(x.at)}`, x.url && [' ', h('a.plain', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open it')])
      : h('details', { 'data-f': `sr${e.key}` }, h('summary', null, h('small', null, `From ${from === 'You' ? 'you' : from ?? 'nobody'}${src.length > 1 ? ` and ${plural(src.length - 1, 'more', 'more')}` : ''}${goal ? `, for: ${goal}` : ''}${i?.kind === 'build' && i.shelf ? `. Tested in ${i.shelf.name}` : ''}`), !sure && chip('Could not be checked', 'need')), src.map(quoted)),
    on ? h('div.acts', null, main, skip && btn('Skip', skip, { quiet: true, f: `sk${e.key}` }), other, e.rec && h('small.rec', null, 'Recommended')) : h('div.acts', null, became(ctx, l, e, go)));
}
/** One press for all it recommends, and one for all it does not. */
function bulk(ctx, l, live) {
  const go = (list, path, body, did) => press(() => several(ctx, list, path, body, did)), rec = live.filter((e) => e.rec && (e.f ? e.f.shelf && !e.f.shelf.paused : e.i?.kind === 'build' && e.i.place)), rest = live.filter((e) => !e.rec && !e.x), save = cat === 'save', many = rec.length > 1 && cat !== 'post';
  return many || (!rec.length && rest.length > 1) ? h('div.acts', null, many && btn(`${save ? 'Save' : 'Queue'} the ${rec.length} it recommends`, go(rec, () => (save ? 'remember' : 'queue'), (e) => (save ? { id: e.lid, n: e.n, seen: e.f.seen } : { id: e.i.id, seen: e.i.seen }), save ? 'saved' : 'queued'), { f: 'allrec' }),
    !rec.length && rest.length > 1 && btn(`Skip the other ${rest.length}`, go(rest, (e) => (e.i ? 'no' : 'skip'), (e) => (e.i ? { id: e.i.id, seen: e.i.seen } : { id: e.lid, n: e.n, seen: e.f.seen }), 'skipped'), { quiet: true, f: 'skiprest' })) : null;
}
/** What the last night or press did, in one line. */
function did(l) {
  const last = l.looks[0], near = last ? l.looks.filter((x) => last.at - x.at < DAY / 2 && !x.error) : [], n = near.filter((x) => !x.aim).reduce((s, x) => s + x.read, 0), goals = [...new Set(near.filter((x) => x.aim).map((x) => x.goal))];
  return near.length ? `${[n && `Sorted ${plural(n, 'thing')}`, goals.length && `${n ? 'looked' : 'Looked'} around for ${goals.map((g) => `“${g}”`).join(' and ')}`].filter(Boolean).join(', and ')}, ${ago(last.at)}` : 'Everything an agent read for you, in one place';
}
export const out = (l) => l.sorting ?? l.aims.find((a) => a.looking) ?? null;
export function brief(ctx, l, go) {
  swept(l);
  const live = entries(l), old = [...held.values()].filter((e) => !live[e.cat].some((x) => x.key === e.key)).map((e) => again(l, e)), list = (c) => (c === 'none' ? [...live.none, ...old.filter((e) => e.cat === c)].sort((a, b) => b.at - a.at || a.n - b.n) : [...live[c], ...old.filter((e) => e.cat === c)].sort((a, b) => !!b.rec - !!a.rec || b.at - a.at || a.n - b.n)), n = waits(l), some = CATS.filter(([c]) => list(c).length);
  if (!cat || (!list(cat).length && some.length)) cat = (CATS.find(([c]) => c !== 'none' && live[c].length) ?? some[0] ?? CATS[0])[0];
  const here = list(cat), busy = out(l), bad = l.looks.filter((x) => x.error && l.looks[0].at - x.at < DAY / 2), room = cat === 'none' && !all ? 12 : Infinity, unseen = Math.max(0, (l.noneTotal ?? 0) - l.none.length), rest = cat === 'none' ? unseen : 0;
  const further_ = press(async () => { all = true; if (rest) { many = further(l.none.length, l.noneTotal); await ctx.load('loop'); } ctx.render(); });
  return h('article.brief', null,
    busy && h('p.note.busy', null, h('span.typing', null, h('i'), h('i'), h('i')), h('span.grow', null, l.sorting ? 'An agent is sorting what came in' : `An agent is looking around for “${busy.title}”`), busy.helper && h('a.textlink', { href: busy.helper }, 'Watch it')),
    h('header', null, icon('article'), h('span.grow', null, did(l))),
    h('h2', null, line(n) || (some.length ? 'Nothing waits for an answer' : 'Nothing in the brief yet')),
    bad.map((x) => h('p.note', null, h('b', null, x.aim ? `The look for “${x.goal}” did not work: ` : 'The last sort did not work: '), x.error)),
    some.length ? h('div.cats', { role: 'group', 'aria-label': 'What to do with it' }, CATS.map(([c, name]) => h('button', { 'aria-pressed': String(cat === c), disabled: !list(c).length, 'data-f': `cat${c}`, onclick: () => { cat = c; all = false; ctx.render(); } }, name, h('b', null, String(live[c].length + (c === 'none' ? unseen : 0)))))) : null,
    cat === 'none' && here.length ? h('p.muted', null, `Read in the last ${l.days} days, and left out. If one belongs somewhere else, move it. The next sort learns from that.`) : null,
    receiptNote(ctx, l),
    bulk(ctx, l, live[cat]),
    here.length ? h('ol.takes', { class: `k-${cat}` }, here.slice(0, room).map((e) => item(ctx, l, e, live[cat].includes(e), go))) : some.length ? null : h('p.muted', null, 'Paste something in, and it is sorted for all your goals.'),
    here.length > room || rest ? btn(all ? `Show more. ${plural(rest, 'older one', 'older ones')}` : `Show all ${here.length + rest}`, further_, { quiet: true, f: 'allnone' }) : null,
    n.all && cat !== 'none' ? h('small.muted', null, l.tonight?.crowd ? `${n.all} wait for you, so the nights bring no more until you answered some.` : `What you leave for ${l.days} days goes to “Not now” by itself.`) : null,
    l.old.length ? h('details', { 'data-f': 'oldnews' }, h('summary', null, h('small', null, `Not now: ${plural(l.old.length, 'thing')} worth knowing that waited longer`)), h('ol.takes.k-save', null, l.old.slice(0, allOld ? undefined : 30).map((f) => item(ctx, l, news(f), true, go))), l.old.length > 30 && !allOld && btn(`Show all ${l.old.length}`, () => { allOld = true; ctx.render(); }, { quiet: true, f: 'allold' })) : null,
    queue(ctx, l, go),
    l.looks.length ? h('details', { 'data-f': 'looks' }, h('summary', null, h('small', null, 'What it read, and where it looked')), h('ul.rows', null, l.looks.slice(0, 12).map((x) => h('li', null, h('button.row', { 'data-f': `lk${x.id}`, onclick: () => go.look(x.id) }, h('i.sq', { class: x.error ? 'need' : x.made.length + x.findings.length ? 'done' : 'off' }), h('span.grow', null, h('b', null, x.aim ? `Looked around for “${x.goal}”` : `Sorted ${plural(x.read, 'thing')}`), h('small', null, `${ago(x.at)}. ${x.error ? 'It did not work' : led(x)}`)), icon('back', 'turn')))))) : null,
    l.moves.length ? h('details', { 'data-f': 'moves' }, h('summary', null, h('small', null, 'What the next sort learns from you')), h('ul.rows', null, l.moves.map((m) => h('li.said', { 'data-row': `mv${m.id}`, 'data-ask': true }, h('span.grow', null, h('small', null, m.text)), btn('Undo', undo(ctx, 'unmove', { id: m.id }), { quiet: true, f: `mv${m.id}`, title: 'The next sort does not hear of it. The thing itself stays where you put it' }))))) : null);
}
export const led = (x) => [x.made.length && plural(x.made.length, 'idea'), x.findings.filter((f) => !f.idea && !f.gone).length && `${x.findings.filter((f) => !f.idea && !f.gone).length} worth knowing`].filter(Boolean).join(', ') || 'Nothing new';

/** What the owner approved, in the order it will be tested. */
/** What holds this one alone, and not all of them. With five results waiting nothing begins, whatever it is. The owner's yes to it as it is now lifts it. */
export const heldBy = (l, i) => (i.holds && !(i.holds === l.blocked && l.ideas.filter((x) => ['ready', 'trying'].includes(x.state)).length >= 5) ? i.holds : null);
export const queued = (l) => l.ideas.filter((i) => i.state === 'queued').sort((a, b) => a.ord - b.ord || a.queued_at - b.queued_at);
export function queue(ctx, l, go) {
  const q = queued(l), busy = l.ideas.filter((i) => i.state === 'trying'), next = l.next.map((id) => q.find((i) => i.id === id)).filter(Boolean), off = l.blocked ?? (next.length || !q.length ? null : 'Nothing in it can start now. Each one says why.');
  if (!q.length && !busy.length) return null;
  // What holds one stands in its own row. What holds all of them is said once, above. The ones that Test now begins say so.
  const holds = (i) => i.trial?.error ?? heldBy(l, i), alone = q.some((i) => heldBy(l, i) === l.blocked);
  const up = (s) => s && s[0].toUpperCase() + s.slice(1), why = (i) => holds(i) ?? up([next.includes(i) ? 'Next' : l.blocked ? null : 'Waits its turn', i.kind === 'words' ? 'A draft' : i.shelf && `in ${i.shelf.name}`, i.by === 'auto' ? 'its goal needs no asking' : `${hand(i) ?? 'you'} approved it`].filter(Boolean).join(', '));
  const anyway = (i) => press(async () => {
    let r;
    try { r = await api('loop/queue', { id: i.id, seen: i.seen }); } finally { await ctx.load('loop'); }
    toast(went(ctx.S.data.loop, i.kind, r, i.id));
  });
  const move = (i, up) => press(async () => { await api('loop/order', { id: i.id, up }); await ctx.load('loop'); });
  return h('section.queue', null, h('header', null, h('div.grow', null, h('h3', null, 'The queue'), h('small', null, !q.length ? (busy.every((i) => i.stuck) ? 'Nobody can say yet that an agent is on it' : 'An agent is on it, in its own copy') : off ? `Test now is off. ${l.blocked && alone ? 'It waits for your word.' : off}` : !l.on ? 'Every night is off, so press Test now when you like' : l.tonight?.tests ? `Tested tonight at ${l.hour}:00, two a night, in this order` : 'A night takes two, in this order')),
    q.length ? btn('Test now', press(async () => {
      const same = since(ctx), r = await api('loop/now', { queue: l.queueSeen }).catch(async (x) => { await ctx.load('loop'); throw x; }), ids = (list) => list.map(({ id, why }) => ({ id, why })), sure = r.started.filter((x) => x.sure !== false), asked = r.started.filter((x) => x.sure === false);
      await report(ctx, same, [[were(sure.length, 'started'), ids(sure)], [`${were(asked.length, 'asked for')}, not confirmed yet`, ids(asked)], [were(r.held.length, 'not started'), ids(r.held)]], `${plural(r.left, 'helper')} left today.`);
      if (document.activeElement?.dataset?.f === 'testnow') document.querySelector('.receipt')?.focus();
    }), { disabled: !!off, f: 'testnow', title: off ?? `Starts: ${next.map((i) => i.title).join(', and ')}` }) : null),
    h('ol', null, busy.map((i) => h('li', { 'data-row': `q:${i.id}` }, h('i.sq', { class: i.stuck ? 'need' : 'run' }), h('button.grow', { 'data-f': `qi${i.id}`, onclick: () => go.idea(i.id) }, i.title, h('small', { class: i.stuck ? 'warn' : '' }, i.stuck ?? (i.kind === 'words' ? 'Being written now' : 'Being tested now'))))), q.map((i, n) => h('li', { 'data-row': `q:${i.id}`, 'data-ask': true }, h('span.no', { class: next.includes(i) ? 'next' : '' }, String(n + 1)), h('button.grow', { 'data-f': `qi${i.id}`, onclick: () => go.idea(i.id) }, i.title, h('small', { class: holds(i) ? 'warn' : '' }, why(i))),
      q.length > 1 && [h('button.icon', { 'aria-label': `Earlier: ${i.title}`, title: 'Earlier', disabled: !n, 'data-f': `up${i.id}`, onclick: move(i, true) }, icon('back', 'up')), h('button.icon', { 'aria-label': `Later: ${i.title}`, title: 'Later', disabled: n === q.length - 1, 'data-f': `dn${i.id}`, onclick: move(i, false) }, icon('back', 'dn'))],
      h('button.icon', { 'aria-label': `Take out: ${i.title}`, title: 'Take it out', 'data-f': `tk${i.id}`, onclick: undo(ctx, 'unqueue', { id: i.id }, i.seen) }, icon('close')),
      heldBy(l, i) ? settledNear(i.before, `q${i.id}`, holds(i)) : null,
      heldBy(l, i) ? h('div.acts', null, btn('Approve it anyway', anyway(i), { f: `aa${i.id}` }), btn('Look at it', () => go.idea(i.id), { quiet: true, f: `la${i.id}` })) : null))));
}

/** Anything can go to any goal and any place. The next sort is told, so it gets better at it. */
export function placeDialog(ctx, l, e, done) {
  const { i, f, x } = e, k = 'pl:goal', what = i ? { what: 'idea', id: i.id, seen: i.seen } : f ? { what: 'finding', id: e.lid, n: e.n, seen: f.seen } : { what: 'find', id: x.id }, mine = i?.aim ?? f?.goal, able = (a) => !!a?.t3_project;
  setTyped(k, (l.aims.find((a) => a.id === mine) ?? l.aims.find(able) ?? l.aims[0])?.id ?? '');
  open((close) => {
    // The goal goes along as it stood in this window. If it was changed since, nothing is moved, the window closes, and it says so.
    const body = h('div.pad'), put = (go) => press(async () => {
      const same = since(ctx), aim = l.aims.find((a) => a.id === typed(k));
      hold(e);
      let r;
      try {
        r = await api('loop/place', { ...what, go, ...(aim ? { aim: aim.id, aimRev: aim.rev } : {}) });
        // It comes near something settled that was not on the screen. So it waits in the brief, with that beside it.
        if (asks(r)) held.delete(e.key);
        // The version that comes back is of what was moved. What it became has its own, and its row shows that one.
        else Object.assign(held.get(e.key) ?? {}, { to: r.id, saved: r.state === 'saved', back: r.lid ? { lid: r.lid, n: r.n } : null, seen: i && r.id === i.id ? r.seen : null });
        if (asks(r)) cat = go === 'post' ? 'post' : 'test';
      } catch (y) {
        held.delete(e.key);
        throw y;
      } finally {
        close();
        await ctx.load('loop');
      }
      done?.(r);
      ctx.render();
      toast(asks(r) ? asksFirst(same() && r.why) : `${r.state === 'saved' ? 'In TensorBank.' : went(ctx.S.data.loop, go === 'post' ? 'words' : 'build', r)} The next sort knows.`, asks(r));
    });
    const draw = () => {
      const a = l.aims.find((y) => y.id === typed(k)), shelf = a ? a.shelf : i ? i.shelf : f?.shelf, shut = shelf?.paused || (a && !shelf);
      paint(body, h('h2', null, 'Where does it belong?'), h('p.muted.clip', null, i ? i.title : f ? f.says : x.text || x.url),
        l.aims.length ? field('Which goal does it help?', h('select', { keep: k, onchange: draw }, l.aims.map((y) => h('option', { value: y.id }, y.title)), h('option', { value: '' }, 'None of them'))) : null,
        h('div.three', null, [['test', 'gear', 'Test it', able(a) ? 'It goes in the queue, and is tested in a copy of the project' : 'Choose a goal that has a project', !able(a)], ['post', 'post', 'Post about it', 'An agent drafts it from your real work', false], ['save', 'check', shelf ? `Save to ${shelf.name}` : 'Save it', shelf?.paused ? 'Saving is paused there. Switch it on in TensorBank' : 'To TensorBank, marked as read and not tested', !!shut]].map(([go, pic, name, small, off]) => h('button', { type: 'button', disabled: off, 'data-f': `pl${go}`, onclick: put(go) }, icon(pic), h('b', null, name), h('small', null, small)))),
        h('div.acts', null, btn('Cancel', close, { quiet: true })));
    };
    draw();
    return body;
  }, { label: 'Where does it belong' });
}

/** On top of My five minutes: the brief is one of the things a morning is for. */
export function teaser(ctx, go) {
  const l = ctx.S.data.loop, n = l && waits(l), rec = n?.rec.filter((e) => e.i.place) ?? [];
  // The press says yes to these, so they are named.
  return n?.all ? h('section.card.teaser', null, h('div.grow', null, h('b', null, 'Your brief'), h('small', null, line(n)), rec.length ? h('ul.recs', null, rec.map((e) => h('li', null, h('small', null, e.i.title, e.i.shelf ? ` (${e.i.shelf.name})` : '')))) : null), rec.length ? btn(rec.length === 1 ? 'Queue the one it recommends' : `Queue the ${rec.length} it recommends`, press(async () => {
    const same = since(ctx), r = await each(ctx, rec, () => 'queue', (e) => ({ id: e.i.id, seen: e.i.seen }));
    // What was not done is said in the brief, where it can be looked at.
    if (r.not.length) { go(); return report(ctx, same, outcome(r, 'queued')); }
    await ctx.load('loop');
    const now = ctx.S.data.loop, soon = r.done.filter((x) => x.when === 'tonight').length;
    toast(soon && soon < r.done.length ? `In the queue. ${word(soon)} of them ${soon === 1 ? 'is' : 'are'} tested tonight at ${now.hour}:00.` : went(now, 'build', { state: 'queued', when: soon ? 'tonight' : null }));
  }), { f: 'fiverec' }) : null, btn('Open it', go, { main: true, f: 'fivebrief' })) : null;
}
