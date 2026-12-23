// What the owner's agents may do in the Square, what waits for the owner's word, and what they did.
import { ago, api, btn, h, open, plural, press, toast, toggle } from './ui.js';

const LEVELS = [['do', 'Everything'], ['ask', 'Ask me'], ['look', 'Look only'], ['none', 'Nothing']];
const ONE = [['', 'Like the rest here'], ['do', 'Without asking'], ['ask', 'Ask me'], ['none', 'Never']];
const LESS = [['', 'Like all of them'], ['look', 'Look only'], ['none', 'Not at all']];
const HOW = { done: 'Done', doing: 'Under way', failed: 'Did not work', no: 'You said no', old: 'Nobody answered', undone: 'Taken back' };
// What was only begun goes on by itself, and an answer is there when T3 Code took it. Neither is called done before it is.
const how = (x) => (x.state === 'done' && x.begins ? 'Started' : x.state === 'doing' && x.action === 'question/answer' ? 'On its way' : HOW[x.state] ?? x.state);
const pick = (label, value, list, change, f) => h('select', { value, 'aria-label': label, 'data-f': f, onchange: (e) => void press(() => change(e.target.value))({ currentTarget: e.target }) }, list.map(([v, n]) => h('option', { value: v }, n)));

// Read when Settings is open, and again when what Settings shows has changed. Nobody needs it to begin with.
let got = null, of = null, saving = Promise.resolve();
addEventListener('unpaired', () => { got = of = null; });
const reads = (ctx, d) => { if (of === d) return; of = d; api('rights').then((r) => { got = r; ctx.render(); }, () => { of = null; }); };
const place = (ctx, x) => x.title && x.machine && h('button.plain', { 'data-f': `at${x.id}`, onclick: () => ctx.openTask(x.machine, x.thread) }, x.title);

export function agentsCard(ctx, d) {
  reads(ctx, d);
  const v = got, body = (...kids) => h('section.card', null, h('h2', null, 'What your agents may do'), h('p.muted', null, 'Ask any of your agents “How do I ... in TensorSquare?”, or let it do it. Bots, and what the Square starts by itself, cannot.'), ...kids);
  if (!v?.rights) return body(h('p.muted', null, 'Loading'));
  const r = v.rights, set = (patch) => {
    const mine = (saving = saving.then(async () => { got = await api('rights/set', { patch }); }));
    saving = saving.catch(() => undefined);
    // Also when it failed: then the page shows what holds, and not what was wished for.
    return mine.then(() => ctx.load('settings', 'make')).finally(() => ctx.render());
  };
  // An empty choice takes the exception away.
  const own = Object.keys(r.areas).length, acts = Object.keys(r.acts).length, less = v.conns.filter((c) => c.limit).length;
  return body(
    h('div.may', null, h('b.grow', null, 'In the whole Square'), pick('In the whole Square', r.all, LEVELS, (x) => set({ all: x }), 'mayall')),
    toggle('Wait for my yes when it counts', r.word, (x, el) => press(() => set({ word: x }))({ currentTarget: el }), 'For what cannot be taken back, what the world sees and what speaks for you. You say yes in the task, or here'),
    h('details', { 'data-f': 'mayparts' }, h('summary', null, 'Part by part', own + acts > 0 && h('small', null, ` ${plural(own + acts, 'exception')}`)),
      v.areas.map((a) => h('div.maypart', null, h('div.may', null, h('span.grow', null, h('b', null, a.name), h('small', null, a.holds)), pick(a.name, a.level, LEVELS, (x) => set({ areas: { [a.key]: x === r.all ? null : x } }), `may${a.key}`)),
        h('details', { 'data-f': `may1${a.key}` }, h('summary', null, h('small', null, 'Each action', a.acts.some((x) => x.set) && `. ${plural(a.acts.filter((x) => x.set).length, 'exception')}`)),
          h('ul.mayacts', null, a.acts.map((x) => h('li.may', null, h('span.grow', null, x.title, x.word && r.word && !x.set && a.level === 'do' && h('small', null, 'Waits for your word when it counts')), pick(x.title, x.set ?? '', ONE, (y) => set({ acts: { [x.name]: y || null } }), `do${x.name}`)))))))),
    h('details', { 'data-f': 'mayless' }, h('summary', null, 'Agent by agent', less > 0 && h('small', null, ` ${plural(less, 'exception')}`)), h('ul.mayacts', null, v.conns.map((c) => h('li.may', null, h('span.grow', null, h('b', null, c.name), h('small', null, c.some ? 'It is for some projects only, so it has their memory, and none of the pages here' : c.id === 'here' ? 'An agent with a shell on the machine of the Square' : '')), pick(c.name, c.limit ?? '', LESS, (x) => set({ conns: { [c.id]: x || null } }), `less${c.id}`))))),
    h('details', { 'data-f': 'maydid' }, h('summary', null, 'What agents did here', v.did.length > 0 && h('small', null, ` ${v.did.length}`)),
      v.did.length ? h('ul.rows', null, v.did.map((x) => h('li.said', null, h('i.sq', { class: { done: x.begins ? '' : 'done', doing: 'run', failed: 'need' }[x.state] ?? '' }), h('span.grow', null, h('b', null, x.line), h('small', null, `${how(x)}. ${x.who}`, place(ctx, x) && [' in ', place(ctx, x)], `, ${ago(x.at)}`), x.word && h('small', null, /^You pressed/.test(x.word) ? x.word : `You wrote: “${x.word}”`), x.state === 'failed' && x.why && h('small', null, x.why)),
        x.can && btn('Undo', press(async () => { await api('rights/undo', { id: x.id }); await ctx.load('settings', 'make'); }, 'Taken back'), { quiet: true, f: `un${x.id}` })))) : h('p.muted', null, 'Nothing yet.')));
}

/** On Make: an agent wants to do something that needs the owner's word. What one agent asks for in one task stands on one card, so a list of first rules is one press. */
export const wants = (ctx, all) => {
  const by = new Map();
  for (const x of all) { const k = `${x.who}/${x.machine}/${x.thread}`; by.set(k, [...(by.get(k) ?? []), x]); }
  return [...by.values()].map((xs) => want(ctx, xs));
};
/** All of it, however long, with the four signs that stand behind it in the chat. */
const line = (x) => [x.line, ' ', x.code && h('small', null, `[${x.code}]`)];
const want = (ctx, xs) => {
  const x = xs[0], many = xs.length > 1, why = [...new Set(xs.map((y) => (y.why === 'the owner wants to be asked' ? 'you want to be asked' : y.why.replace('the owner', 'you'))))];
  // One after the other, and only what stands here. Also when one does not wait any more: then it goes from the card.
  const say = (yes, some) => press(async () => {
    const bad = [], on = [];
    let last;
    try { for (const y of some) try { last = await api('rights/answer', { id: y.id, yes }); if (yes && last.state === 'failed') bad.push(last.why ?? 'Settings, under What agents did here, says why.'); else if (last.state === 'doing') on.push(y); } catch (e) { bad.push(e.message); } } finally { await ctx.load('make', 'settings'); }
    if (bad.length) throw new Error(some.length === 1 ? (last ? `It did not work. ${bad[0]}` : bad[0]) : `${bad.length} of ${some.length} did not work${on.length ? `, and ${on.length} ${on.length === 1 ? 'is' : 'are'} still under way` : ''}. ${bad[0]}`);
    if (yes) toast(!on.length ? (some.length > 1 ? `Done, all ${some.length}` : 'Done') : some.length === 1 ? (some[0].action === 'question/answer' ? 'On its way' : 'It is under way') : on.length === some.length ? `All ${on.length} are under way` : `${some.length - on.length} done, ${on.length} still under way`);
  });
  return h('article.ask', null, h('header', null, h('i.sq.need'), h('span.grow', null, `${x.who} asks for your word`, many && ` on ${xs.length} things`, place(ctx, x) && [' in ', place(ctx, x)]), h('small', null, ago(x.at))),
    many ? h('ul.rows', null, xs.map((y) => h('li.said', null, h('span.grow.wants', null, line(y)), btn('No', say(false, [y]), { quiet: true, f: `no${y.id}` }), btn('Yes', say(true, [y]), { f: `yes${y.id}` })))) : h('p.wants', null, line(x)),
    h('p.muted', null, `Nothing happened yet. It asks, because ${why.join(', and ')}.`),
    h('footer', null, h('span.grow'), btn(many ? 'No to all' : 'No', say(false, xs), { quiet: true, f: many ? `noall${x.id}` : `no${x.id}` }), btn(many ? `Yes to all ${xs.length}` : 'Yes, do it', say(true, xs), { main: true, f: many ? `yesall${x.id}` : `yes${x.id}` })));
};

/** One guide, plainly set. It is our own text, from the docs folder. */
const lines = (t) => t.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|`{3}\w*\n?|`/g, '').replace(/^\|[-| ]+\|$\n?/gm, '').replace(/^\| ?(.*?) ?\|$/gm, (_, x) => x.split(' | ').filter(Boolean).join(': '));
export async function guide(ctx, q) {
  const r = await api(`how?q=${encodeURIComponent(q)}`);
  open((close) => h('div.pad', null, h('h2', null, r.guide?.title ?? q), r.guide ? h('p.told', null, lines(r.guide.text)) : h('p.muted', null, 'No guide says it in one place.'),
    r.doing.length > 0 && h('div.acts', null, [...new Map(r.doing.filter((x) => !x.look).map((x) => [x.at, x])).values()].slice(0, 2).map((x) => btn(`Go there: ${WHERE[x.at] ?? x.at}`, () => { close(); ctx.go(x.at); }, { f: `to${x.at}` }))),
    h('p.muted', null, 'An agent of yours can do most of this for you. Ask it in T3 Code.'), h('div.acts', null, btn('Close', close, { main: true }))), { label: 'How to' });
}
const WHERE = { make: 'Make', share: 'Share', hear: 'Hear', learn: 'Learn', bank: 'TensorBank', loop: 'The Loop', roadmap: 'Roadmap', github: 'GitHub', site: 'Your website', tests: 'Model tests', packs: 'Feedback', five: 'My five minutes', settings: 'Settings' };
