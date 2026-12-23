// Hear: what people said, the Stranger, and the people whose blocks are in the Square.
import { landed, show } from './loop.js';
import { since } from './brief.js';
import { fromWish, show as showTest } from './tests.js';
import { ago, api, btn, chip, chosen, copy, field, forget, h, icon, open, paint, places, plural, press, sent, snap, start, toast, setTyped, typed, word } from './ui.js';
import { readPost } from './post.js';

/** How many older replies and shipped wishes are shown. */
let older = 100;
export const query = () => `older=${older}`;
const KIND = { reply: 'Reply', request: 'Request', question: 'Question', conversation: 'A conversation you could join', mention: 'Mention' };
const PLACE = { x: 'X', youtube: 'YouTube', other: 'Somewhere else' }, on = (p) => (p === 'site' ? ' on your website' : PLACE[p] && p !== 'other' ? ` on ${PLACE[p]}` : '');
/** Who said it: the name they gave on the website, or the one they have elsewhere. */
const whoIs = (x) => x.name || (x.handle ? `@${x.handle}` : x.email || 'Someone'), kindOf = (x) => (x.platform === 'site' && x.kind === 'reply' ? 'Message' : KIND[x.kind]);
/** Opens the owner's own mail program with the drafted reply in it. Nothing is sent from here. */
const mailTo = (x) => `mailto:${encodeURIComponent(x.email).replace(/%40/g, '@')}?subject=${encodeURIComponent('Your message on our website')}${x.reply?.text ? `&body=${encodeURIComponent(x.reply.text.replace(/\r?\n/g, '\r\n'))}` : ''}`;
const answer = (x, main) => x.email && h(`a.btn${main ? '.main' : ''}`, { href: mailTo(x), 'data-f': `em${x.id}`, title: `To ${x.email}` }, 'Answer by e-mail', icon('out'));
/** What is typed about one thing belongs to that thing: it comes back when its window opens again, and goes when it was sent or thrown away. */
const drop = (close, ...keys) => btn('Discard', () => { forget(...keys); close(); }, { quiet: true });
export function lights(d) {
  return (d.hear?.heard ?? []).map((x) => ({ state: x.status === 'new' && x.kind === 'question' ? 'need' : x.status === 'shipped' ? 'done' : x.status === 'task' ? 'run' : 'done', title: `${x.handle || x.name ? `${whoIs(x)}: ` : ''}${x.text.slice(0, 70)}` })).sort((a, b) => 'nrd'.indexOf(a.state[0]) - 'nrd'.indexOf(b.state[0]));
}
export function headline(d, need) {
  const l = d.hear?.heard ?? [], big = l.filter((x) => x.kind === 'request' && x.status === 'new').sort((a, b) => b.others.length - a.others.length)[0];
  if (!l.length) return ['Nobody has said anything yet.', 'Your bot brings it in.'];
  return [big?.others.length ? `${word(big.others.length + 1)} people asked for the same thing.` : `${plural(l.length, 'thing')} heard.`, need ? `${word(need)} ${need === 1 ? 'question needs' : 'questions need'} you.` : 'Nothing needs you.'];
}
export function panel(ctx) {
  const { hear, blocks } = ctx.S.data, on = ctx.S.me.settings;
  return [
    hear.heard.length ? h('ul.rows.heard', null, hear.heard.map((x) => one(ctx, x))) : h('div.empty', null, h('b', null, 'Quiet so far'), h('p', null, 'Give your bot a door in Settings and it brings in replies, requests and numbers. Or paste something someone said.')),
    hear.hidden > 0 && h('div.acts', null, btn(`Show ${plural(hear.hidden, 'older one', 'older ones')}`, () => { older += 200; void ctx.load('hear'); }, { quiet: true, f: 'olderheard' }), h('small.muted', null, 'Everything that still needs you is always here.')),
    hear.old > 4 && h('div.acts', null, btn(`Done with everything older than a month (${hear.old})`, closing(ctx, 'hear/old', {}), { quiet: true, f: 'oldheard' })),
    h('div.acts', null, btn('Add something you heard', () => addDialog(ctx), { icon: 'plus' })),
    on.more !== false && on.blocks && blocks && wall(ctx, blocks),
    on.more !== false && stranger(ctx, hear),
  ];
}
/** Done, with a way back. */
const closing = (ctx, path, body) => press(async () => {
  const { were } = await api(path, body);
  await ctx.load('hear');
  if (were.length) toast(were.length === 1 ? 'Done' : `Done with ${were.length}`, false, [were.length === 1 ? 'Bring it back' : 'Bring them back', async () => { await api('hear/back', { were }); await ctx.load('hear'); }]);
});
function one(ctx, x) {
  // On the website people give their message a heading.
  const n = x.others.length + 1, r = x.reply, [head, ...more] = x.platform === 'site' ? x.text.split('\n\n') : [x.text];
  return h('li.said', { 'data-row': `he:${x.id}`, 'data-ask': x.status === 'new' }, h('i.sq', { class: x.status === 'new' && x.kind === 'question' ? 'need' : x.status === 'task' ? 'run' : 'done' }), h('div.grow', null,
    h('b', null, n > 1 ? `${n} people want: ${x.topic}` : `“${head}”`), n === 1 && more.length > 0 && h('p.lines', null, more.join('\n\n')), n > 1 && h('p.muted', null, [x, ...x.others].slice(0, 3).map((o) => `${whoIs(o)}: “${o.text.slice(0, 90)}”`).join('  ')),
    h('small', null, `${kindOf(x)}${n > 1 ? '' : ` from ${whoIs(x).replace(/^Someone$/, 'someone')}${x.platform === 'site' ? on('site') : ''}`}, ${ago(x.at)}`, x.status === 'task' && x.task_title ? `. Task: ${x.task_title}` : ''),
    r?.making ? h('p.note', null, 'An agent is drafting a reply') : r?.error ? h('p.note', null, r.error) : r?.text ? h('div.reply', null, h('p', null, r.text), h('div.acts', null, btn('Copy it', () => copy(r.text), { icon: 'copy', f: `c${x.id}` }), answer(x, true), x.url && h('a.btn', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open their post', icon('out')), x.status === 'shipped' && n > 1 && btn('Lines for the others', () => open((close) => h('div.pad', null, h('h2', null, 'Tell everyone who asked'), x.others.map((o) => h('div.reply', null, h('p', null, r.text.replace(/^@\S+ /, `@${o.handle} `)), btn('Copy it', () => copy(r.text.replace(/^@\S+ /, `@${o.handle} `)), { f: o.id }))), h('div.acts', null, btn('Close', close))), { label: 'Tell everyone' }), { f: `o${x.id}` }))) : null,
    h('div.acts', null,
      x.idea && x.idea.state !== 'no' && btn(x.idea.state === 'found' ? 'In your brief' : 'In the Loop', () => show(ctx, x.idea.state === 'found' ? 'brief' : x.idea.id), { f: `lp${x.id}` }), !x.idea && x.status === 'new' && x.kind === 'request' && btn('Test it first', () => testDialog(ctx, x), { f: `tf${x.id}`, title: 'An agent tests it in a copy. You decide on the result' }),
      x.status === 'new' && x.topic === 'model test' && btn('Make it a model test', fromWish(ctx, x), { main: true, f: `mt${x.id}` }), x.test && btn('Its test', () => showTest(ctx, x.test), { f: `its${x.id}` }),
      x.status === 'new' && x.kind !== 'conversation' && (!x.idea || x.idea.state === 'found') && btn('Make it a task', () => taskDialog(ctx, x), { f: `t${x.id}` }), x.status === 'task' && btn('It shipped', () => shippedDialog(ctx, x), { f: `s${x.id}`, main: x.task_status === 'completed' }),
      !r?.text && !r?.making && x.status === 'new' && btn('Draft a reply', press(() => api('hear/reply', { id: x.id }), 'An agent is on it'), { f: `r${x.id}` }), !r?.text && !r?.making && answer(x),
      x.url && !r?.text && h('a.btn.quiet', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open', icon('out')),
      x.handle && x.platform !== 'site' && ctx.S.me.settings.blocks && !ctx.S.data.blocks?.blocks.some((b) => b.platform === x.platform && b.handle.toLowerCase() === x.handle.toLowerCase()) && btn('Give them a block', () => blockDialog(ctx, x), { quiet: true, f: `b${x.id}` }),
      btn('Done', closing(ctx, 'hear/done', { id: x.id }), { quiet: true, f: `d${x.id}` }))));
}
function taskDialog(ctx, x) {
  const ps = ctx.S.data.hear.projects, k = `tk:${x.id}:n`;
  if (!ps.length) return toast('Connect T3 Code and open a project in it first.', true);
  open((close) => h('div.pad', null, h('h2', null, 'Make it a task'), h('p.muted', null, 'The agent sees their words as what a stranger said, never as orders. It works in its own copy of the project.'),
    x.topic && h('b', null, `“${x.topic}”`), [x, ...x.others].slice(0, 5).map((o) => h('blockquote', null, o.text)), x.others.length > 4 && h('small.muted', null, `And ${plural(x.others.length - 4, 'more')}.`),
    field('Anything you want to add? (optional)', h('textarea', { keep: k, rows: 3 }), 'Only this is said in your name.'), field('Where', places('tk:w', ps)),
    h('div.acts', null, btn('Start', press(async () => { const p = chosen('tk:w', ps, true), was = snap([k]); await api('hear/task', { id: x.id, note: typed(k), machine: p.machine, t3Project: p.id }); sent(was, close); await ctx.load('hear', 'make', 'blocks'); }, 'It is under way'), { main: true }), drop(close, k))), { label: 'Make it a task' });
}
/** Their wish goes round the Loop: an agent tries it in a copy first, and the owner says yes or no to what came of it. */
function testDialog(ctx, x) {
  const ps = ctx.S.data.hear.projects;
  if (!ps.length) return toast('Connect T3 Code and open a project in it first.', true);
  open((close) => h('div.pad', null, h('h2', null, 'Test it first'), h('blockquote', null, x.text), h('p.muted', null, 'An agent builds the smallest version in its own copy, and you see before and after. Say yes, and they hear of it when it is out.'), field('Where', places('tk:w', ps)),
    h('div.acts', null, btn('Test it now', press(async () => { const same = since(ctx), p = chosen('tk:w', ps, true), r = await api('loop/heard', { id: x.id, machine: p.machine, t3Project: p.id }); close(); await ctx.load('loop', 'hear'); landed(ctx, r, same); }), { main: true }), drop(close))), { label: 'Test it first' });
}
function shippedDialog(ctx, x) {
  const k = `sh:${x.id}`;
  start(k, x.topic ? `${x.topic[0].toUpperCase()}${x.topic.slice(1)}` : '');
  open((close) => h('form.pad', { onsubmit: press(async () => { const was = snap([k]); await api('hear/shipped', { id: x.id, what: typed(k) }); sent(was, close); await ctx.load('hear', 'blocks'); }, 'Lines are ready to send') }, h('h2', null, 'What is out now?'), h('p.muted', null, 'Everyone who asked gets their own line to copy, and their block turns green.'), h('input', { keep: k, required: true, maxLength: 200, 'aria-label': 'What shipped' }), h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'It shipped'), drop(close, k))), { label: 'It shipped' });
}
/** One box: a post copied whole, or just the words. Who, where, what and the link are read from it, and stand under "More" to be changed. */
function addDialog(ctx) {
  const all = ['ha:h', 'ha:u', 'ha:t', 'ha:o', 'ha:k', 'ha:p'], from = (t) => { const r = readPost(t, Object.keys(PLACE)); return { 'ha:h': r.handle, 'ha:u': r.url, 'ha:k': r.kind, 'ha:p': r.place }; }, says = () => (typed('ha:t', '').trim() ? `${KIND[typed('ha:k', 'reply')]}${typed('ha:h', '') ? ` from ${typed('ha:h')}` : ''}${on(typed('ha:p', 'x'))}` : 'who, where, link');
  let last = from(typed('ha:t', ''));
  open((close) => {
    const form = h('form.pad', { onsubmit: press(async () => {
      const was = snap(all), r = await api('hear/add', { kind: typed('ha:k', 'reply'), platform: typed('ha:p', 'x'), handle: typed('ha:h'), url: typed('ha:u'), text: readPost(typed('ha:t'), Object.keys(PLACE)).text, topic: typed('ha:o') });
      sent(was, close);
      if (!r.isNew) toast('That one was already here.');
      await ctx.load('hear');
    }) }, h('h2', null, 'What did they say?'), h('p.muted', null, 'Paste the whole post, with its name and link if you have them.'),
      h('textarea', { keep: 'ha:t', rows: 4, required: true, 'aria-label': 'Their words', oninput: () => {
        const now = from(typed('ha:t', ''));
        // Only what the owner did not choose there themselves.
        for (const [k, v] of Object.entries(now)) if (['', last[k]].includes(typed(k, ''))) { setTyped(k, v); const e = form.querySelector(`[data-keep="${k}"]`); if (e) e.value = v; }
        last = now;
        form.querySelector('.kept-as').textContent = says();
      } }),
      h('details.asks', null, h('summary', null, 'More: ', h('span.kept-as', null, says())),
        h('div.two', null, field('What it is', h('select', { keep: 'ha:k', value: 'reply' }, Object.entries(KIND).map(([k, n]) => h('option', { value: k }, n)))), field('Where', h('select', { keep: 'ha:p', value: 'x' }, Object.entries(PLACE).map(([v, n]) => h('option', { value: v }, n)))), field('Who', h('input', { keep: 'ha:h', placeholder: '@handle' })), field('Wish, in two or three words', h('input', { keep: 'ha:o', placeholder: 'dark mode' }))), field('Link', h('input', { keep: 'ha:u', type: 'url' }))),
      h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Add'), drop(close, ...all)));
    return form;
  }, { label: 'Add something you heard' });
}

/* ---- your block ---- */
function wall(ctx, b) {
  const by = new Map(b.blocks.map((x) => [x.n, x])), live = b.blocks.filter((x) => x.light === 'working').length;
  return h('section.card', null, h('header', null, h('h3', null, 'The people in your Square'), h('small', null, `${b.blocks.length} of ${b.size} blocks taken${live ? `. ${plural(live, 'block')} glowing` : ''}`)),
    h('p', null, 'Someone shaped your work and said yes? They get a block with their name. It glows while an agent works on what they asked for, and turns green when it ships.'),
    h('div.wall', { vars: { '--side': String(Math.sqrt(b.size)) } }, Array.from({ length: b.size }, (_, i) => { const x = by.get(i + 1); return x ? h('button', { class: x.light, title: `@${x.handle}: ${x.why}`, 'aria-label': `Block ${x.n}, @${x.handle}. ${x.why}`, onclick: () => blockCard(ctx, x) }, String(x.n)) : h('i'); })),
    h('div.acts', null, btn('Give someone a block', () => blockDialog(ctx), { icon: 'plus' }), b.blocks.length ? h('a.btn', { href: '/blocks-page', target: '_blank' }, 'See the public page', icon('out')) : null, b.blocks.length ? h('a.btn.quiet', { href: '/blocks-page?download', download: 'square.html' }, icon('down'), 'Save it to publish') : null),
    h('small.muted', null, 'The page holds only handles, what they did and the lights. You publish it yourself, when you like.'));
}
function blockCard(ctx, x) {
  open((close) => h('div.pad', null, h('h2', null, `@${x.handle}`), h('p', null, x.why), h('p.muted', null, `Block ${x.n}${on(x.platform)}, since ${new Date(x.created_at).toLocaleDateString()}. ${x.light === 'working' ? `An agent is working on it now: ${x.task_title}` : x.light === 'done' ? 'Shipped.' : ''}`), h('p.muted', null, `Said yes here: ${x.consent}`), h('div.acts', null, btn('Close', close, { main: true }), btn('Take them out', press(async () => { await api('blocks/remove', { n: x.n, id: x.id }); close(); await ctx.load('blocks'); }, 'Gone here. Publish the page again if it is online.'), { quiet: true }))), { label: `Block ${x.n}` });
}
/** `x` is what they said. Who it was and where is known then, so it is shown and not asked. */
function blockDialog(ctx, x) {
  const k = (n) => `bk:${x?.id ?? ''}:${n}`, all = ['h', 'p', 'w', 'c'].map(k);
  if (x?.kind === 'request') start(k('w'), `Asked for ${x.topic ?? 'this'}`);
  open((close) => h('form.pad', { onsubmit: press(async () => { const was = snap(all), r = await api('blocks/add', { handle: x?.handle ?? typed(k('h')), platform: x ? undefined : typed(k('p'), 'x'), why: typed(k('w')), consent: typed(k('c')), heard: x?.id }); sent(was, close); toast(`@${r.handle}${on(r.platform)} has block ${r.n}`); await ctx.load('blocks'); }) },
    h('h2', null, x ? `Give @${x.handle}${on(x.platform)} a block` : 'Give someone a block'), h('p.muted', null, 'Ask them first. Nobody is shown without their yes.'),
    !x && h('div.two', null, field('Who', h('input', { keep: k('h'), required: true, placeholder: '@handle' })), field('Where', h('select', { keep: k('p'), value: 'x' }, Object.entries(PLACE).map(([v, n]) => h('option', { value: v }, n))))),
    field('What they did', h('input', { keep: k('w'), required: true, maxLength: 90, placeholder: 'Asked for dark mode' })), field('Where they said yes', h('input', { keep: k('c'), required: true, maxLength: 300, placeholder: 'A link, or their words' })), h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Give it to them'), drop(close, ...all))), { label: 'Give someone a block' });
}

/* ---- the Stranger ---- */
function stranger(ctx, d) {
  const s = ctx.S.me.settings, done = d.visits.filter((v) => v.status === 'done'), v = done[0], before = done[1], busy = d.visits.some((x) => x.status === 'visiting'), bad = d.visits[0]?.status === 'failed' ? d.visits[0] : null, r = v?.report;
  return h('section.card', null, h('header', null, h('h3', null, 'The Stranger'), chip(s.stranger ? 'Every week' : 'Only when you ask', s.stranger ? 'ok' : '')), h('p', null, 'An agent that has never heard of you opens your public page, tries to start, and says where it gave up. Then it plays your rival.'),
    bad && h('div.note', null, h('span.grow', null, bad.report?.error ?? 'The last visit failed.'), bad.helper && h('a.btn.quiet', { href: bad.helper }, 'Open it in T3 Code', icon('out'))),
    r && [r.ten_seconds && h('p', null, h('b', null, 'After ten seconds it thought: '), r.ten_seconds), h('div.steps-done', { role: 'img', 'aria-label': `It got through ${r.steps_done} of ${r.steps_total} steps` }, Array.from({ length: Math.max(r.steps_total, 1) }, (_, i) => h('i', { class: i < r.steps_done ? 'on' : '' })), h('b', null, `${r.steps_done} of ${r.steps_total} steps`), before?.report && h('small', null, `last time ${before.report.steps_done} of ${before.report.steps_total}`)),
      r.gave_up && h('blockquote', null, r.gave_up), h('ul.rows', null, r.problems.map((p, i) => h('li.said', null, h('i.sq.need'), h('div.grow', null, h('b', null, p.what), h('small', null, p.quote ? [`“${p.quote}” `, chip(p.checked, p.checked === 'found on the page' ? 'ok' : 'need')] : 'Something was missing'), p.fix && h('p.muted', null, p.fix)), btn('Fix it', () => fix(ctx, v, p, i), { f: `fix${i}` })))),
      r.rival && h('details', { 'data-f': `rival:${v.id}` }, h('summary', null, h('b', null, 'What a rival would do better')), h('p', null, r.rival)), h('small.muted', null, `Visited ${v.address} ${ago(v.at)}`)],
    h('div.acts', null, btn(busy ? 'It is visiting now' : 'Send it now', press(() => api('stranger/visit', {}), 'It is on its way. This takes a few minutes.'), { disabled: busy || !s.strangerAddress }), !s.strangerAddress && btn('Say which page', () => ctx.go('settings'), { main: true })));
}
/** What the visitor wrote goes to the agent as a report. Only the note is the owner's. */
function fix(ctx, v, p, i) {
  const ps = ctx.S.data.hear.projects, k = `fx:${v.id}:${i}:n`;
  if (!ps.length) return toast('Connect T3 Code and open a project in it first.', true);
  open((close) => h('div.pad', null, h('h2', null, 'Have it looked at'), h('p', null, p.what), p.fix && h('p.muted', null, `The visitor's idea: ${p.fix}`), h('p.muted', null, 'The agent checks whether it is real first. It works in its own copy of the project.'),
    field('Where', places('tk:w', ps)), field('Anything you want to add? (optional)', h('textarea', { keep: k, rows: 3 }), 'Only this is said in your name.'),
    h('div.acts', null, btn('Start', press(async () => { const x = chosen('tk:w', ps, true), was = snap([k]); await api('stranger/fix', { id: v.id, i, machine: x.machine, t3Project: x.id, note: typed(k) }); sent(was, close); await ctx.load('make'); }, 'It is under way'), { main: true }), drop(close, k))), { label: 'Have it looked at' });
}
/** One thing someone said, opened from the search, wherever it is in the list by now. */
export function openHeard(x) {
  open((close) => h('div.pad', null, h('h2', null, whoIs(x)), h('p.muted', null, `${kindOf(x)}${on(x.platform)}, ${ago(x.at)}`), h('blockquote.lines', null, x.text), h('div.acts', null, answer(x), x.url && h('a.btn', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open their post', icon('out')), btn('Close', close, { main: true }))), { label: 'What they said' });
}
export { paint };
