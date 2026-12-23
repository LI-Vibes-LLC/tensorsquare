// Share: videos, graphics, posts and articles from real work, and the Night Shift. The owner posts, always.
import { ago, api, btn, chip, chosen, confirm, copy, field, forget, h, icon, nf, onHeld, open, paint, places, plural, press, sent, setTyped, snap, toast, toggle, typed, word } from './ui.js';
import * as site from './site.js';
import * as tests from './tests.js';
import * as packs from './packs.js';
import { COUNT_MAX, FONT, H, letters, OTHER, W, drawStory, player, recorder, telling, upload } from './story.js';

const WEEK = 7 * 86_400_000;
const KIND = { video: 'Video', graphic: 'Graphic', post: 'Post', article: 'Article' };
const ACTS = { walk: 'Walks in', ask: 'Asks (bubble)', wait: 'Waits (clock)', build: 'Builds a word', wrong: 'It was wrong (note)', rewind: 'Undoes it', happy: 'It works', count: 'Counts to a number', say: 'Only words', vote: 'The vote' };
/** How many posts and episodes that are out are shown. "Show more" asks for more. */
let out = 10, eps = 0;
export const query = () => `older=${Math.max(30, out)}`, nightQuery = () => `older=${Math.max(20, eps)}`;
const bots = (ctx) => (ctx.S.data.settings?.connections ?? []).some((c) => !c.revoked && c.kind === 'bot');
const say = { making: 'Being made', check: 'Facts to check', voice: 'Needs your voice', ready: 'Ready to pick', picked: 'Picked. Post it when you like' };

/** The first draft: nothing is open to drafts yet. Asked here, where the owner is, instead of sending them to look for a switch in TensorBank. */
async function mayUse(ctx) {
  await ctx.load('bank');
  const ps = (ctx.S.data.bank?.projects ?? []).filter((p) => !['general', 'everywhere', 'only-me'].includes(p.key)), done = (p) => (ctx.S.data.make?.tasks ?? []).filter((t) => t.project === p.key && ['completed', 'idle'].includes(t.status)).length;
  if (!ps.length || ps.some((p) => p.shareable)) return true;
  const on = new Set();
  return new Promise((ok) => {
    let said = false;
    open((close) => {
      const body = h('div.pad'), draw = () => paint(body, h('h2', null, 'Which projects may drafts use?'), h('p.muted', null, 'A draft is made from what your agents finished there. You read it before anything goes out. Leave out what is private or belongs to a client.'),
        h('div.ticks', null, ps.map((p) => h('label.tick', null, h('input', { type: 'checkbox', checked: on.has(p.key), onchange: (e) => { if (e.currentTarget.checked) on.add(p.key); else on.delete(p.key); draw(); } }), `${p.name}, ${plural(done(p), 'finished task')}`))),
        h('div.acts', null, btn('Use them and draft', press(async () => { if (!on.size) throw new Error('Tick at least one.'); for (const key of on) await api('bank/project', { key, shareable: true }); said = true; close(); ok(true); }), { main: true }), btn('Not now', close, { quiet: true })));
      draw();
      return body;
    }, { label: 'Projects for drafts', onclose: () => { if (!said) ok(false); } });
  });
}
export function lights(d, ctx) {
  const p = d.share?.pieces ?? [], e = (d.night?.episodes ?? []).filter((x) => x.status !== 'none');
  return [
    ...p.filter((x) => x.status !== 'posted').map((x) => ({ state: x.status === 'making' ? 'run' : 'need', title: `${x.title}. ${say[x.status]}`, go: () => studio(ctx, x.id) })),
    ...e.filter((x) => x.status !== 'posted').map((x) => ({ state: x.status === 'making' ? 'run' : 'need', title: `The Night Shift, episode ${x.n}`, go: () => episode(ctx, x.id) })),
    ...e.filter((x) => x.status === 'posted').map((x) => ({ state: x.winner === null ? 'run' : 'done', title: `The Night Shift, episode ${x.n}`, go: () => episode(ctx, x.id) })),
    ...p.filter((x) => x.status === 'posted').map((x) => ({ state: 'done', title: x.title, go: () => studio(ctx, x.id) })),
  ].sort((a, b) => 'nrd'.indexOf(a.state[0]) - 'nrd'.indexOf(b.state[0]));
}
export function headline(d, need) {
  const made = (d.make?.tasks ?? []).filter((t) => ['completed', 'idle'].includes(t.status) && t.updated_at > Date.now() - WEEK).length, out = (d.share?.pieces ?? []).filter((p) => p.status === 'posted' && p.posted_at > Date.now() - WEEK).length;
  return [made ? `${word(made)} ${made === 1 ? 'thing' : 'things'} finished this week.` : 'What is worth sharing today?', out ? `You posted ${word(out).toLowerCase()}.` : need ? `${word(need)} ready for you.` : made ? 'You posted nothing yet.' : ''];
}

export function panel(ctx) {
  const { share, night } = ctx.S.data, more = ctx.S.me.settings.more !== false, ps = share.pieces, open = ps.filter((p) => p.status !== 'posted'), posted = ps.filter((p) => p.status === 'posted'), total = share.postedTotal ?? posted.length;
  return [
    maker(ctx),
    [...unsaved].map(([id, x]) => h('div.note', { 'data-f': `u${id}` }, h('span.grow', null, `Your recording for “${x.title}” is not saved yet.`), btn('Open it', () => (id.startsWith('ep_') ? episode : studio)(ctx, id), { main: true, f: `uo${id}` }), btn('Save it to this computer', () => download(x), { f: `ud${id}` }), btn('Throw it away', () => { unsaved.delete(id); ctx.render(); }, { quiet: true, f: `ut${id}` }))),
    more && tests.needsYou(ctx.S.data) && tests.door(ctx), site.needsYou(ctx.S.data) && site.door(ctx),
    more && ctx.S.me.settings.night && night && nightCard(ctx, night),
    open.length ? [h('h3', null, open.some((p) => p.status === 'ready') ? 'Pick one' : 'Drafts'), h('div.picks', null, open.map((p) => pick(ctx, p)))]
      : h('div.empty', null, h('b', null, 'No drafts yet'), h('p', null, 'Press one of the four above. It is made from work that finished in projects you marked as shareable, or from what you type.')),
    posted.length ? [h('h3', null, 'Out there'), h('ul.rows', null, posted.slice(0, out).map((p) => {
      const v = p.numbers.find((n) => n.name === 'views'), mine = p.call?.guesses.find((g) => g.mine);
      return h('li', null, h('button.row', { 'data-f': p.id, onclick: () => studio(ctx, p.id) }, h('i.sq.done'), h('span.grow', null, h('b', null, p.title), h('small', null, `${KIND[p.kind]}, ${ago(p.posted_at)}${mine ? `. You guessed ${nf(mine.value)}` : ''}`)), h('span.num', null, v ? nf(v.value) : 'No count', h('small', null, v ? 'views' : 'yet'))));
    })), total > out && btn(`Show more. ${plural(total - out, 'older post')}`, () => { out += 30; void ctx.load('share'); }, { quiet: true, f: 'moreposts' })] : null,
    more && !tests.needsYou(ctx.S.data) && tests.door(ctx), more && packs.door(ctx), !site.needsYou(ctx.S.data) && site.door(ctx),
  ];
}
function maker(ctx) {
  const go = (kind) => press(async () => { const was = snap(['about']), about = typed('about', '').trim(); if (!about && !(await mayUse(ctx))) return; await api('share/make', { kind, about, count: kind === 'post' ? 2 : 1 }); was.forget(); toast('An agent is on it. It takes a few minutes.'); });
  return h('section.maker', null, field('Topic (optional)', h('input', { keep: 'about', placeholder: 'What it is about', autocomplete: 'off' }), 'Left empty, it looks at what your agents finished this week.'),
    h('div.four', null, ['video', 'graphic', 'post', 'article'].map((k) => h('button', { onclick: go(k), 'data-f': `mk${k}` }, icon(k), KIND[k]))));
}
const svgUrls = new Map();
const freeSvgs = () => { for (const { url } of svgUrls.values()) URL.revokeObjectURL(url); svgUrls.clear(); };
addEventListener('unpaired', freeSvgs);
// A picture shown on its own cannot use this page's font, so the font travels inside it. The server has already checked the drawing.
const fonts = new Map(), wants = (svg) => ['inter.woff2', ...(OTHER.test(svg) ? ['inter-more.woff2'] : [])];
/** Fetches what the letters in this drawing need, the first time there is one. */
const fontReady = (svg) => Promise.all(wants(svg).filter((n) => !fonts.has(n)).map(async (n) => {
  const b = await (await fetch(new URL(n, import.meta.url))).blob(), url = await new Promise((ok, no) => { const f = new FileReader(); f.onload = () => ok(f.result); f.onerror = no; f.readAsDataURL(b); });
  if (fonts.has(n)) return;
  fonts.set(n, `@font-face{font-family:Inter;font-weight:100 900;src:url(${String(url).replace(/^data:[^;,]*/, 'data:font/woff2')})${n === 'inter.woff2' ? '' : ';unicode-range:U+0100-FFFF'}}`);
  freeSvgs();
})).catch(() => undefined);
/** The drawing in the page: at once, and again as soon as its letters are there. */
function drawn(p) {
  const img = h('img', { src: svgUrl(p), alt: p.body.alt ?? '' });
  if (wants(p.body.svg).some((n) => !fonts.has(n))) void fontReady(p.body.svg).then(() => { img.src = svgUrl(p); });
  return img;
}
export function svgUrl(p) {
  const had = svgUrls.get(p.id);
  if (had?.rev === p.rev) return had.url;
  if (had) setTimeout(() => URL.revokeObjectURL(had.url), 10_000); // something may still be drawing the old one
  const url = URL.createObjectURL(new Blob([p.body.svg.replace(/<svg\b[^>]*>/, (t) => `${t}<style>${wants(p.body.svg).map((n) => fonts.get(n) ?? '').join('')}</style>`)], { type: 'image/svg+xml' }));
  svgUrls.set(p.id, { rev: p.rev, url });
  return url;
}
function thumb(p) {
  if (p.status === 'making') return h('span.th.wait', null, h('i'), h('i'), h('i'));
  if (p.kind === 'graphic' && p.body.svg) return h('span.th', null, drawn({ ...p, body: { ...p.body, alt: '' } }));
  if (p.body.beats) return h('span.th.tall', null, still(p.body.beats));
  if (p.kind === 'article') return h('span.th.text', null, 'Aa');
  return h('span.th.text', null, h('em', null, (p.body.text ?? '').slice(0, 60)));
}
/** One frame, from the most telling moment. */
export function still(beats, o = {}) {
  const c = h('canvas');
  c.width = W / 3; c.height = H / 3;
  const g = c.getContext('2d');
  g.scale(1 / 3, 1 / 3);
  const draw = () => drawStory(g, beats, telling(beats), o);
  draw();
  if (document.fonts?.check && !document.fonts.check(FONT, JSON.stringify(beats))) void letters(beats).then(draw);
  return c;
}
function pick(ctx, p) {
  const g = p.call?.guesses.length ?? 0, failed = p.status !== 'making' && !p.body.text;
  return h('button.pick', { class: p.status, 'data-f': p.id, onclick: () => studio(ctx, p.id) }, thumb(p),
    h('span.grow', null, h('b', null, p.title), h('small', null, p.origin.error ?? p.origin.changing ?? `${KIND[p.kind]}. ${say[p.status]}`), typed(`s:${p.id}:rev`, null) !== null ? h('small.warn', null, 'You have changes here that are not saved') : p.unsourced.length ? h('small.warn', null, `${plural(p.unsourced.length, 'number')} without a source`) : g ? h('small', null, plural(g, 'guess', 'guesses')) : null), chip(failed ? 'Did not work' : p.status === 'picked' ? 'Picked' : p.status === 'ready' ? 'Ready' : p.status === 'making' ? 'Making' : 'To do', p.status === 'picked' ? 'ok' : p.status === 'making' ? '' : 'need'));
}

/** Two versions of the same words: the one saved meanwhile, and the one typed here. Nothing is replaced until the owner, who sees both, says which. */
const clash = (what, now, mine, use, drop) => h('section.card.alert', null, h('b', null, `This ${what} changed after you began typing`), h('p', null, 'Your words are still in the boxes. Look at what was saved meanwhile, then choose.'),
  now.map(([label, text]) => h('details', { 'data-f': `now:${label}`, open: true }, h('summary', null, `${label}, as saved now`), h('blockquote.saved', null, text || 'Nothing'))),
  h('div.acts', null, btn('Put my words in its place', use, { main: true }), btn('Copy my words', () => copy(mine.map(([label, text]) => `${label}\n${text}`).join('\n\n'))), btn('Drop mine, take the saved one', drop, { quiet: true })));
const inT3 = (link) => link && h('a.btn.quiet', { href: link }, 'Open it in T3 Code', icon('out'));
const scenes = (b) => (b ?? []).map((x) => [x.line, x.small, x.text].filter(Boolean).join('. ')).join('\n');

/* ---- the studio: one piece, everything about it ---- */
const NAMES = { text: 'The post', headline: 'Headline', markdown: 'The article', script: 'What you say', beats: 'The scenes' };
const FIELDS = ['text', 'headline', 'markdown', 'script', 'beats'];
/** Every press names the version it was made on, and the server refuses it on any other. What was typed stays typed until it is saved or dropped. */
export async function studio(ctx, id) {
  const listed = () => ctx.S.data.share?.pieces.find((x) => x.id === id), fresh = async () => listed() ?? api(`piece?id=${encodeURIComponent(id)}`);
  let p;
  try { p = await fresh(); } catch (e) { return toast(e.status === 404 ? 'That draft is not here any more.' : e.message, true); }
  const body = h('div.studio', { oninput: () => touched() }), foot = h('footer'), key = (k) => `s:${id}:${k}`, keys = [...FIELDS, 'rev'].map(key), boxes = ['chg', 'call', 'num', 'url'].map(key);
  let desk = null, closed = false, moving = false, from = ctx.S.data.share;
  const fixed = () => ['posted', 'making'].includes(p.status) || !p.body.text;
  const changed = (k) => typed(key(k), null) !== null && JSON.stringify(typed(key(k))) !== JSON.stringify(p.body[k] ?? '');
  const dirty = () => !fixed() && FIELDS.some(changed), words = (k) => (fixed() ? p.body[k] : typed(key(k), p.body[k])) ?? '';
  /** The version the typing began on is kept with it, also over a reload. If the draft changed since, the owner sees both before either is saved. */
  const crossed = () => dirty() && typed(key('rev'), p.rev) !== p.rev;
  const touched = () => {
    if (!dirty()) forget(key('rev'));
    else if (typed(key('rev'), null) === null) setTyped(key('rev'), p.rev);
    drawFoot();
  };
  const again = async () => {
    p = await api(`piece?id=${encodeURIComponent(id)}`);
    draw();
  };
  const saveWords = async () => {
    if (!dirty()) return;
    if (crossed()) { draw(); throw new Error('This draft changed after you began typing. Choose which words to keep first.'); }
    const patch = Object.fromEntries(FIELDS.filter(changed).map((k) => [k, typed(key(k))])), was = snap(FIELDS.map(key), true);
    p = await api('share/edit', { id, patch, rev: typed(key('rev'), p.rev) });
    // Letters typed while it was being saved are not in it, in whichever box, so they stay as a change of their own.
    was.forget();
    dirty() ? setTyped(key('rev'), p.rev) : forget(key('rev'));
  };
  /** o.save: unsaved words are saved first. o.any: they do not matter for this. Otherwise it waits until they are saved or dropped. o.sent: what to empty once it was accepted. */
  const run = async (path, extra = {}, o = {}) => {
    if (dirty() && !o.any && !o.save) throw new Error('Save your changes first, or drop them.');
    const was = o.sent && snap([key(o.sent)]), said = { ...extra }; // read now, and not after the words were saved
    try {
      if (o.save) await saveWords();
      const r = await api(path, { id, rev: p.rev, takes: p.takes, ...said });
      if (was) was.forget();
      p = r?.rev ? r : await api(`piece?id=${encodeURIComponent(id)}`);
    } catch (e) {
      if (e.status === 409) await again().catch(() => undefined);
      throw e;
    }
    draw();
    void ctx.load('share', 'learn');
  };
  const act = (path, extra, said, o) => press(() => run(path, extra, o), said);
  const d = open(() => body, { full: true, label: p.title, onclose: () => { closed = true; desk?.stop(() => left(ctx)); clearInterval(watch); ctx.render(); } });
  const watch = setInterval(async () => {
    if (closed || moving || from === ctx.S.data.share) return;
    from = ctx.S.data.share;
    const n = await fresh().catch((e) => (e.status === 404 ? null : undefined));
    if (closed || n === undefined) return;
    if (!n) { toast('That draft is not here any more.', true); if (!dirty()) d.close(); return; }
    if (!desk?.busy() && JSON.stringify(n) !== JSON.stringify(p)) { p = n; draw(); }
  }, 1000);
  const drop = press(async () => { forget(...keys); draw(); });
  /** Seen both, and theirs it is: on the version that is on the screen now, not on one that came since. */
  const mineInstead = () => { setTyped(key('rev'), p.rev); return saveOnly(); };
  /** A new attempt is a new draft. The owner is taken to it, and the empty one leaves without a word. */
  const retry = press(async () => {
    moving = true;
    let r;
    try { r = await api('share/retry', { id }); } finally { moving = false; }
    d.close();
    await ctx.load('share', 'five');
    await studio(ctx, r.id);
  }, 'An agent is on it again');
  const bin = press(async () => {
    const at = { rev: p.rev, takes: p.takes }; // what the owner is looking at, not what is there when they press
    if (!(await confirm('Bin this draft?', `It is gone for good${p.body.voice || desk?.busy() ? ', with its recording' : ''}.`, 'Bin it'))) return;
    try { await api('share/bin', { id, ...at }); } catch (e) { if (e.status === 409) await again().catch(() => undefined); throw e; }
    forget(...keys, ...boxes);
    desk?.drop();
    d.close();
    void ctx.load('share');
  });

  const preview = () => {
    if (p.status === 'making') return h('div.empty', null, h('b', null, 'An agent is making this'), h('p', null, 'You can close this. It will light up in the Square when it is ready.'));
    if (!p.body.text) return h('div.empty', null, h('b', null, 'This one did not work'), h('p', null, p.origin.error ?? 'Nothing came back.'), h('div.acts', null, p.origin.retry && btn('Try again', retry, { main: true }), inT3(p.helper), btn('Bin it', bin, { quiet: true, f: 'bin2' })));
    if (p.kind === 'graphic') return h('div.art', null, drawn(p), h('p.muted', null, p.body.alt));
    if (p.kind === 'video') {
      desk ??= videoDesk({ id, story: { beats: p.body.beats, title: '', foot: '' }, voice: p.body.voice, video: p.body.video, script: () => words('script'), locked: () => p.status === 'posted', stale: () => p.body.voiceStale, before: saveWords, title: () => p.title, at: () => ({ rev: p.rev, takes: p.takes }), done: async (n) => { p = n; draw(); void ctx.load('share'); }, refused: again });
      desk.set({ beats: words('beats') }, p.body.voice, p.body.video);
      return desk.el;
    }
    if (p.kind === 'article') return h('div.paper', null, h('h1', null, words('headline')), md(words('markdown')));
    return h('div.tweet', null, h('i.face'), h('div', null, h('b', null, ctx.S.me.settings.ownerName || 'You'), h('div.t', null, words('text')), h('small', null, `${[...words('text')].length} characters`)));
  };
  const drawFoot = () => {
    if (closed) return;
    foot.hidden = p.status === 'posted' || (p.status !== 'making' && !p.body.text);
    paint(foot, btn('Bin it', bin, { quiet: true }), h('span.grow'),
      crossed() ? h('small.muted', null, 'Choose which words to keep first')
        : dirty() ? [btn('Drop my changes', drop, { quiet: true }), btn('Save changes', saveOnly, { main: true })]
        : p.status === 'ready' ? btn('Pick this one', act('share/pick', {}, 'Picked. Now post it yourself.'), { main: true })
          : p.status === 'picked' ? handOver(ctx, p, d.close, (url, at) => run('share/posted', { url, ...at })) : null);
  };
  const saveOnly = press(async () => { try { await saveWords(); } catch (e) { if (e.status === 409) await again().catch(() => undefined); throw e; } draw(); void ctx.load('share', 'learn'); }, 'Saved');
  const draw = () => {
    if (closed) return;
    const done = p.status === 'posted', all = p.call?.guesses ?? [], mine = all.find((g) => g.mine), others = all.filter((g) => !g.mine), busy = p.status === 'making' || p.origin.changing;
    const area = (k, label, rows) => field(label, h('textarea', { rows, value: p.body[k] ?? '', readOnly: done, onblur: draw, keep: done ? null : key(k) }));
    paint(body, h('header', null, h('span.grow', null, h('h2', null, p.title), h('small', null, `${KIND[p.kind]}. ${done ? `Posted ${ago(p.posted_at)}` : p.status !== 'making' && !p.body.text ? 'Did not work' : say[p.status]}`)), h('button.icon', { 'aria-label': 'Close', onclick: d.close }, icon('close'))),
      h('div.cols', { 'data-scroll': 'studio' }, h('div.show', null, preview()),
        p.status !== 'making' && p.body.text && h('div.side', null,
          p.origin.error && h('div.note', null, h('span.grow', null, p.origin.error), inT3(p.helper)),
          busy ? h('p.note', null, `Changing it: ${p.origin.changing}`) : null,
          crossed() && clash('draft', FIELDS.filter(changed).map((k) => [NAMES[k], k === 'beats' ? scenes(p.body[k]) : p.body[k]]), FIELDS.filter(changed).map((k) => [NAMES[k], k === 'beats' ? scenes(words(k)) : words(k)]), mineInstead, drop),
          p.body.voiceStale && !done && h('div.note', null, 'You changed the words after you recorded your voice. Record it again, or keep it. ', btn('It still fits', act('share/keepvoice'))),
          p.kind === 'article' ? [field('Headline', h('input', { value: p.body.headline, readOnly: done, keep: done ? null : key('headline') })), area('markdown', 'The article', 14), area('text', 'The post that goes with it', 3)] : p.kind === 'video' ? [area('script', 'What you say, out loud', 5), area('text', 'The post that goes with it', 3), !done && beatsEditor(key('beats'), p.body.beats, (b) => { desk?.set({ beats: b }); touched(); draw(); })] : area('text', p.kind === 'graphic' ? 'The post that goes with it' : 'The post', 8),
          facts(p, done, act('share/vouch', {}, 'Marked as checked by you'), dirty()),
          !done && p.guessed.length ? h('section', null, h('h3', null, 'It guessed these for you'), p.guessed.map((g, i) => h('div.guessed', null, h('span.grow', null, h('small', null, g.question), h('b', null, g.chose), h('p', null, `Or: ${g.instead}`)), !busy && btn('Use the other one', act('share/revise', { change: i }, 'An agent is changing it', { save: true }), { f: `g${i}` })))) : null,
          callBox(p, mine, others, done, key, act),
          p.status === 'picked' && bots(ctx) && toggle('Let my bots read it and guess', p.open, (on, el) => act('share/open', { on })({ currentTarget: el }).then((r) => { if (el.checked !== p.open) el.checked = p.open; return r; }), 'They see this one post before it is up. Nothing else you have not posted.'),
          done && site.itsPage(ctx, p, d.close),
          done ? h('section', null, h('h3', null, 'Numbers'), h('p', null, p.numbers.length ? p.numbers.slice(0, 5).map((n) => `${nf(n.value)} ${n.name} (${n.source}, ${ago(n.at)})`).join('. ') : 'None yet. Your bot brings them, or type them here.'), h('form.inline', { onsubmit: act('share/number', { get value() { return typed(key('num')); }, name: 'views' }, undefined, { any: true, sent: 'num' }) }, h('input', { type: 'number', min: 0, placeholder: 'Views now', 'aria-label': 'Views now', required: true, keep: key('num') }), h('button.btn', { type: 'submit' }, 'Save')), p.posted_url ? h('a.btn.quiet', { href: p.posted_url, target: '_blank', rel: 'noopener noreferrer' }, 'Open the post', icon('out')) : btn('Add its link', () => postedDialog(key('url'), async (url) => { p = await api('share/link', { id, url }); draw(); void ctx.load('share'); }, false, 'Save the link')))
            : !busy && h('form.inline', { onsubmit: act('share/revise', { get change() { return typed(key('chg'), '').trim(); } }, 'An agent is changing it', { save: true, sent: 'chg' }) }, h('input', { placeholder: 'Ask for a change', 'aria-label': 'Ask for a change', required: true, keep: key('chg') }), h('button.btn', { type: 'submit' }, 'Change it')))),
      foot);
    drawFoot();
  };
  onHeld(body, draw);
  onHeld(foot, () => drawFoot());
  draw();
}
function facts(p, done, vouch, unsaved) {
  const s = p.sources;
  if (!s.length && (done || !p.unsourced.length)) return null;
  return h('details.facts', { 'data-f': `facts:${p.id}`, open: p.unsourced.length > 0 && !done }, h('summary', null, p.unsourced.length && !done ? h('b.warn', null, `${plural(p.unsourced.length, 'number')} without a source: ${p.unsourced.join(', ')}`) : h('b', null, `${plural(s.filter((x) => x.ok).length, 'claim')} checked against your work`)),
    h('ul', null, !done && (p.stand ?? []).map((x) => h('li.no', null, icon('close'), h('span', null, x.shown, x.n.join(', ') !== x.shown && h('small', null, `Nothing here shows where ${x.n.length > 1 ? 'these come' : 'this comes'} from: ${x.n.join(', ')}`)))), s.map((x) => h('li', { class: x.ok ? 'ok' : 'no' }, icon(x.ok ? 'check' : 'close'), h('span', null, x.claim, h('q', null, x.quote), !x.ok && h('small', null, 'Those words were not found where it says'))))), p.unsourced.length && !done ? (unsaved ? h('small.muted', null, 'Save your changes first. Then the numbers are checked again.') : btn('I checked these myself', vouch)) : null);
}
function callBox(p, mine, others, done, key, act) {
  if (done && !p.call?.guesses.length) return null;
  return h('section', null, h('h3', null, 'Call it'), h('p.muted', null, done ? 'Guesses were locked before you posted.' : 'How many views after two days? Guesses lock when you post.'),
    mine?.stale && !done ? h('div.note', null, h('span.grow', null, `You guessed ${nf(mine.value)}, but the post has changed since.`), btn('It still stands', act('share/guess', { views: mine.value }, undefined, { any: true }))) : null,
    mine ? h('div.calls', null, h('span', null, 'You'), h('b', null, nf(mine.value)), others.flatMap((g) => [h('span', { title: g.because }, g.stale && !done ? `${g.who}, before the change` : g.who), h('b', null, nf(g.value))]), p.call.result !== null && [h('span.r', null, 'What happened'), h('b.r', null, nf(p.call.result))]) : null,
    !done ? h('form.inline', { onsubmit: act('share/guess', { get views() { return typed(key('call')); } }, undefined, { any: true, sent: 'call' }) }, h('input', { type: 'number', min: 0, placeholder: mine ? 'Change your guess' : 'Your guess', 'aria-label': 'Your guess', required: true, keep: key('call') }), h('button.btn', { type: 'submit' }, mine ? 'Change' : 'Call it'), !mine && others.length ? h('small.muted', null, `${plural(others.length, 'other guess', 'other guesses')} hidden until you make yours`) : null) : null);
}
/** Only the version that was picked. While anything is unsaved, this is not shown. */
function handOver(ctx, p, close, posted) {
  const text = p.body.text, video = p.body.video;
  return h('div.hand', null,
    p.kind === 'graphic' && btn('Save the picture', press(() => savePng(p)), { icon: 'down' }), video && h('a.btn', { href: `/files/${video}?download`, download: '' }, icon('down'), 'Save the video'), p.kind === 'article' && btn('Copy the article', press(() => copyRich(p)), { icon: 'copy' }),
    btn('Copy the post', () => copy(text, 'Copied. Paste it where you post.'), { icon: 'copy' }), h('a.btn', { href: `https://x.com/intent/post?text=${encodeURIComponent(text)}`, target: '_blank', rel: 'noopener noreferrer' }, 'Open X', icon('out')), site.toSite(ctx, p, close),
    btn('I posted it', () => { const at = { rev: p.rev, takes: p.takes }; postedDialog(`s:${p.id}:url`, (url) => posted(url, at), true); }, { main: true }));
}
/** Closes only when the link was accepted. A wrong one stays in the box to be corrected. `key` is the post it belongs to. */
function postedDialog(key, done, optional, label = 'It is up') {
  open((close) => h('form.pad', { onsubmit: press(async () => { const was = snap([key]); await done(typed(key, '')); sent(was, close); }) }, h('h2', null, 'Where is it?'), h('p', null, 'Paste the link, so your bot knows which post to watch.'), h('input', { keep: key, type: 'url', placeholder: 'https://x.com/you/status/…', 'aria-label': 'Link to the post', required: !optional }), h('div.acts', null, h('button.btn.main', { type: 'submit' }, label), btn('Cancel', close, { quiet: true }))), { label: 'I posted it' });
}
const savePng = async (p) => save(await png(p), `${slug(p.title)}.png`);
/** A graphic as a picture file, at least 1600 wide. */
export async function png(p) {
  await fontReady(p.body.svg);
  const img = new Image();
  img.src = svgUrl(p);
  await img.decode();
  const c = h('canvas'), k = Math.max(1, 1600 / (img.naturalWidth || 1080));
  c.width = Math.round((img.naturalWidth || 1080) * k); c.height = Math.round((img.naturalHeight || 1080) * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return new Promise((ok) => c.toBlob(ok, 'image/png'));
}
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'square';
export function save(blob, name) {
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}
async function copyRich(p) {
  const box = h('div', null, md(p.body.markdown)), plain = p.body.markdown;
  await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([box.innerHTML], { type: 'text/html' }), 'text/plain': new Blob([plain], { type: 'text/plain' }) })]);
  toast('Copied with its headings. Paste it into the article editor.');
}
/** Enough Markdown for an article. Links are shown as words, not followed. */
export function md(src) {
  const inline = (s) => s.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/).map((x) => (x.startsWith('**') && x.length > 4 ? h('strong', null, x.slice(2, -2)) : x.startsWith('*') && x.length > 2 ? h('em', null, x.slice(1, -1)) : x.startsWith('`') && x.length > 2 ? h('code', null, x.slice(1, -1)) : x));
  return h('div.prose', null, String(src).split(/\n{2,}/).filter((b) => b.trim()).map((b) => {
    const l = b.trim().split('\n'), m = /^(#{1,4})\s+(.*)$/.exec(l[0]);
    if (m) return [h(m[1].length <= 2 ? 'h2' : 'h3', null, inline(m[2])), l.length > 1 && h('p', null, inline(l.slice(1).join(' ')))];
    if (l.every((x) => /^[-*]\s/.test(x))) return h('ul', null, l.map((x) => h('li', null, inline(x.slice(2)))));
    if (l.every((x) => /^\d+[.)]\s/.test(x))) return h('ol', null, l.map((x) => h('li', null, inline(x.replace(/^\d+[.)]\s/, '')))));
    if (l.every((x) => x.startsWith('>'))) return h('blockquote', null, inline(l.map((x) => x.replace(/^>\s?/, '')).join(' ')));
    return h('p', null, inline(l.join(' ')));
  }));
}

/* ---- video: play it, speak over it, save it ---- */
/** Recordings that are not on the server, by what they were made for. They are the owner's own work, so they stay here until saved or thrown away, also when the studio closes. */
const unsaved = new Map();
let mics = 0;
addEventListener('beforeunload', (e) => { if (unsaved.size || mics) e.preventDefault(); });
addEventListener('unpaired', () => unsaved.clear());
const download = (x) => save(x.blob, `recording-${slug(x.title)}.${x.blob.type.includes('mp4') ? 'm4a' : x.blob.type.includes('ogg') ? 'ogg' : 'webm'}`);
const left = (ctx) => { ctx.render(); toast('Your recording is not saved yet. It waits for you in Share.', true); };
/** `o.at()` is the version and the recordings the owner is looking at. */
function videoDesk(o) {
  const pl = player({ ...o.story }), el = h('div.desk'), voiceOf = (at) => at.takes.split('|')[0];
  let voice = o.voice, video = o.video, stopRec = null, saving = 0, sending = false, at = null, gone = null;
  const held = () => unsaved.get(o.id), hold = (blob) => { unsaved.set(o.id, { blob, ...at, title: o.title() }); gone?.(); };
  const own = () => pl.voice(voice ? `/files/${voice}` : null);
  own();
  const secs = () => `${Math.round(pl.secs)} seconds`;
  const bars = h('div.wave', { 'aria-hidden': 'true' }, Array.from({ length: 36 }, () => h('i')));
  const push = (l) => { const b = bars.firstChild; bars.append(b); b.style.setProperty('height', `${8 + Math.min(1, l * 2.2) * 92}%`); };
  const send = async (role, blob, how) => {
    let n;
    sending = true; draw();
    try { n = await upload(o.id, role, blob, how); } catch (e) {
      if (role === 'voice') { if (held()?.blob !== blob) hold(blob); own(); }
      if (e.status === 409) await Promise.resolve(o.refused?.()).catch(() => undefined);
      throw e;
    } finally { saving = 0; sending = false; draw(); }
    if (role === 'voice') unsaved.delete(o.id);
    await o.done(n);
  };
  /** Ends the recording that runs, if one does, and gives it. */
  const end = async () => { const s = stopRec; stopRec = null; mics -= 1; sending = true; pl.pause(); draw(); try { return await s(); } finally { sending = false; } };
  const record = press(async () => {
    await o.before?.();
    const s = await recorder(push);
    // The studio may have closed while the browser asked about the microphone.
    if (gone) return void s();
    stopRec = s; mics += 1; at = o.at();
    pl.voice(null); pl.seek(0); pl.play(); draw();
  });
  const finish = press(async () => {
    if (!stopRec) return;
    const b = await end();
    if (!b.size) { own(); draw(); throw new Error('Nothing was recorded. Check your microphone and try again.'); }
    await send('voice', b, at);
  });
  const film = press(async () => {
    await o.before?.();
    const how = o.at();
    saving = 0.01; draw();
    let b;
    try { b = await pl.record((x) => { saving = Math.max(0.01, x); el.querySelector('.bar i')?.style.setProperty('width', `${Math.round(saving * 100)}%`); }); } catch (e) { saving = 0; draw(); throw e; }
    await send('video', b, how);
    if (b.type !== 'video/mp4') toast('Saved as WebM. X needs MP4: save it from Chrome or Edge.', true);
  });
  const draw = () => { el.classList.toggle('rec', !!stopRec); const can = !o.locked() && o.canVoice?.() !== false, stale = !!o.stale?.(), busy = saving > 0 || sending, mine = !stopRec && !busy && held(), now = o.at(); paint(el, h('div.frame', { onclick: () => !stopRec && !busy && pl.toggle() }, pl.el, !pl.playing && !stopRec && !busy && h('span.playbtn', null, icon('play'))),
    stopRec ? bars : null,
    saving ? h('div.bar', null, h('i', { vars: { width: `${Math.round(saving * 100)}%` } })) : null,
    mine && h('div.note', null, h('span', null, `Your recording is not saved yet.${mine.rev !== now.rev ? ' The words changed since you spoke them.' : ''}${voiceOf(mine) !== voiceOf(now) ? ' Another recording was saved meanwhile. Saving yours takes its place.' : ''}`), btn('Save my recording', press(() => send('voice', mine.blob, { rev: mine.rev, takes: o.at().takes, keep: true })), { main: true }), btn('Save it to this computer', () => download(mine)), btn('Throw it away', () => { unsaved.delete(o.id); draw(); }, { quiet: true })),
    h('div.acts.mid', null, stopRec ? btn('Done talking', finish, { main: true, icon: 'stop' })
      : busy ? h('span.muted', null, 'Saving it. Keep this tab open.')
      : [btn(pl.playing ? 'Pause' : 'Play', () => pl.toggle(), { icon: pl.playing ? 'stop' : 'play', f: 'play' }),
        can && btn(voice ? 'Record again' : 'Record my voice', record, { icon: 'mic', main: !voice || stale }),
        can && !stale && !mine && btn(video ? 'Save the video again' : 'Save the video', film, { main: !!voice && !video, icon: 'down' })]),
    stopRec && h('div.reading', null, h('p', null, o.script())),
    !stopRec && h('small.muted', null, voice ? `Timed to your voice, ${secs()}.${video ? ' Saved.' : ''}` : `${secs()}. It stretches to fit your voice.`)); };
  pl.onstate = draw;
  onHeld(el, draw);
  draw();
  return {
    el, busy: () => !!stopRec || saving > 0 || sending || !!held(),
    /** The studio closes. A recording that runs, or that is not saved, is kept; `say` tells the owner. */
    stop(say) { gone = say; pl.pause(); if (stopRec) void end().then((b) => b.size && hold(b)); else if (held()) say(); },
    /** The draft is gone, and its recording with it. */
    drop() { const s = stopRec; if (s) { stopRec = null; mics -= 1; void s(); } unsaved.delete(o.id); },
    set(s, v, f) { if (stopRec || saving || sending) return; if ((v ?? null) !== (voice ?? null)) { voice = v; own(); } video = f; pl.set(s); if (!pl.playing) draw(); },
  };
}
function beatsEditor(key, beats, change) {
  // Every letter is kept as it is typed; the picture follows when the box is left.
  const now = () => typed(key, null) ?? beats, list = now(), put = (n) => { setTyped(key, n); change(n); }, note = (i, k, v) => setTyped(key, now().map((b, j) => (j === i ? { ...b, [k]: v } : b)));
  const box = (i, k, { say, ...o }) => ({ ...o, value: list[i][k], 'data-f': `${key}${i}${k}`, 'aria-label': say, oninput: (e) => note(i, k, k !== 'secs' ? e.target.value : Number(e.target.value) || now()[i].secs), onchange: () => change(now()) });
  return h('details.beats', { 'data-f': key }, h('summary', null, h('b', null, `The ${list.length} scenes`)), list.map((b, i) => h('div.beat', null, h('select', box(i, 'act', { say: `What happens in scene ${i + 1}` }), Object.entries(ACTS).map(([k, n]) => h('option', { value: k }, n))),
    h('input', box(i, 'line', { say: `Words in scene ${i + 1}`, maxLength: 60 })), h('input', box(i, 'small', { say: `Second line in scene ${i + 1}`, placeholder: 'Second line', maxLength: 80 })),
    ['ask', 'build', 'wrong', 'count'].includes(b.act) && h('input', box(i, 'text', { say: `What scene ${i + 1} shows`, placeholder: 'What it shows', maxLength: b.act === 'build' ? 8 : b.act === 'count' ? COUNT_MAX : 40 })),
    h('input.sec', box(i, 'secs', { say: `Seconds in scene ${i + 1}`, type: 'number', min: 1.5, max: 6, step: 0.5 })), h('button.icon', { 'aria-label': `Remove scene ${i + 1}`, disabled: list.length <= 2, onclick: () => put(now().filter((_, j) => j !== i)) }, icon('close')))),
  btn('Add a scene', () => put([...now().filter((b) => b.act !== 'vote'), { act: 'say', line: 'New words', small: '', text: '', secs: 3 }, ...now().filter((b) => b.act === 'vote')]), { icon: 'plus' }));
}

/* ---- the Night Shift ---- */
const EP = { making: 'Being written', draft: 'Read it and approve it', approved: 'Speak it, save it, post it', posted: 'Voting is open', none: 'No episode' };
function nightCard(ctx, n) {
  const e = n.episodes.find((x) => x.status !== 'none'), none = n.episodes[0]?.status === 'none' ? n.episodes[0] : null, busy = n.episodes.some((x) => x.status === 'making');
  const make = btn(e ? 'Write the next one' : 'Write the first one', press(async () => { if (!(await mayUse(ctx))) return; await api('night/make', {}); toast('An agent is writing it from last week’s work'); }), { disabled: busy, main: !e });
  const old = n.episodes.filter((x) => x.id !== e?.id && x.status !== 'none' && x.status !== 'making'), more = (n.olderTotal ?? 0) - n.episodes.filter((x) => x.status === 'none' || x.winner !== null).length;
  return h('section.card.night', null, e && e.beats.length ? h('button.poster', { 'aria-label': `Open episode ${e.n}`, onclick: () => episode(ctx, e.id) }, still(e.beats, { title: 'The Night Shift', options: e.options }), h('span.playbtn', null, icon('play'))) : h('span.poster.none', null, still([{ act: 'walk', line: 'Your agents work at night.', small: '', text: '', secs: 3 }], { title: 'The Night Shift' })),
    h('div.grow', null, h('small.eyebrow', null, 'The Night Shift'), h('h2', null, e ? `Episode ${e.n}: ${e.title}` : 'What your agents really did, as a short film'), h('p', null, e ? (e.winner !== null ? `Viewers chose “${e.options[e.winner].label}”.${e.task ? ` ${e.task.status === 'completed' ? 'It is finished.' : 'It is under way.'}` : ''}` : EP[e.status]) : 'At the end, viewers choose what an agent does next. The winner becomes a real task when you say so.'),
      e?.status === 'posted' && votesBar(e), none && !busy && h('p.note', null, none.error),
      h('div.acts', null, e && btn(e.status === 'posted' && e.winner === null ? 'Count the votes' : 'Open it', () => episode(ctx, e.id), { main: e.status !== 'posted' || e.winner === null }), (!e || e.status === 'posted') && make, !e && btn('Write one myself', press(async () => { const r = await api('night/blank', {}); await ctx.load('night'); episode(ctx, r.id); }), { quiet: true })),
      old.length || more > 0 ? h('details', { 'data-f': 'oldeps' }, h('summary', null, 'Earlier episodes'), h('ul.rows', null, old.map((x) => h('li', null, h('button.row', { 'data-f': x.id, onclick: () => episode(ctx, x.id) }, h('i.sq', { class: x.status === 'posted' ? 'done' : 'need' }), h('span.grow', null, h('b', null, `Episode ${x.n}: ${x.title}`), h('small', null, x.winner !== null ? `Viewers chose “${x.options[x.winner].label}”` : EP[x.status])))))), more > 0 && btn('Show more', () => { eps = n.episodes.length + 30; void ctx.load('night'); }, { quiet: true, f: 'moreeps' })) : null));
}
function votesBar(e) {
  const a = (e.votes.a ?? 0) + (e.site?.votes?.a ?? 0), b = (e.votes.b ?? 0) + (e.site?.votes?.b ?? 0), all = a + b;
  return h('div.votes', null, [a, b].map((v, i) => h('div', { class: e.winner === i ? 'won' : '' }, h('i', { vars: { width: `${all ? Math.max(2, (v / all) * 100) : 2}%` } }), h('b', null, 'AB'[i]), h('span.grow', null, e.options[i].label), h('span.num', null, nf(v)))));
}
export async function episode(ctx, id) {
  const listed = () => ctx.S.data.night?.episodes.find((x) => x.id === id), fresh = async () => listed() ?? api(`episode?id=${encodeURIComponent(id)}`);
  let e;
  try { e = await fresh(); } catch (x) { return toast(x.status === 404 ? 'That episode is not here any more.' : x.message, true); }
  const body = h('div.studio', { oninput: () => { if (dirty() && typed(key('rev'), null) === null) setTyped(key('rev'), e.rev); drawFoot(); } }), key = (k) => `e:${id}:${k}`;
  let desk = null, closed = false, from = ctx.S.data.night;
  const d = open(() => body, { full: true, label: `The Night Shift, episode ${e.n}`, onclose: () => { closed = true; desk?.stop(() => left(ctx)); clearInterval(watch); ctx.render(); } });
  const changed = (k) => e.status === 'draft' && typed(key(k), null) !== null && JSON.stringify(typed(key(k))) !== JSON.stringify(e[k]), dirty = () => changed('beats') || changed('options'), crossed = () => dirty() && typed(key('rev'), e.rev) !== e.rev;
  const watch = setInterval(async () => {
    if (closed || from === ctx.S.data.night) return;
    from = ctx.S.data.night;
    const n = await fresh().catch((x) => (x.status === 404 ? null : undefined));
    if (closed || n === undefined) return;
    if (!n) { toast('That episode is not here any more.', true); if (!dirty()) d.close(); return; }
    if (!desk?.busy() && JSON.stringify(n) !== JSON.stringify(e)) { e = n; draw(); }
  }, 1000);
  const again = async () => { e = await api(`episode?id=${encodeURIComponent(id)}`); draw(); };
  /** Always on the version the owner is looking at. */
  const run = async (path, extra = {}) => {
    if (dirty()) throw new Error('Save your changes first, or drop them.');
    try {
      const r = await api(path, { id, rev: e.rev, takes: e.takes, ...extra });
      e = r?.beats && r.id === id ? r : await api(`episode?id=${encodeURIComponent(id)}`);
    } catch (x) {
      if (x.status === 409) await again().catch(() => undefined);
      throw x;
    }
    draw();
    void ctx.load('night');
  };
  const act = (path, extra = () => ({}), said) => press(() => run(path, extra()), said);
  const put = (k, v) => { setTyped(key(k), v); if (typed(key('rev'), null) === null) setTyped(key('rev'), e.rev); };
  const drop = press(async () => { forget(key('beats'), key('options'), key('rev')); draw(); });
  const mineInstead = () => { setTyped(key('rev'), e.rev); return saveEdits(); };
  const both = (of) => [changed('options') && ['What viewers choose from', of('options').map((o) => `${o.label}\n${o.task}`).join('\n')], changed('beats') && ['The scenes', scenes(of('beats'))]].filter(Boolean);
  const beats = () => (e.status === 'draft' ? typed(key('beats'), null) : null) ?? e.beats, options = () => (e.status === 'draft' ? typed(key('options'), null) : null) ?? e.options;

  const optionEditor = () => {
    const box = (i, k, o) => ({ ...o, value: options()[i][k], 'data-f': `${key('o')}${i}${k}`, oninput: (x) => put('options', options().map((q, j) => (j === i ? { ...q, [k]: x.target.value } : q))), onchange: () => draw() });
    return h('section', null, h('h3', null, 'What viewers choose from'),
      h('p.muted', null, 'Only things you are happy to see happen. The winner starts only when you press the button.'),
      options().map((_, i) => h('div.option', null, h('b', null, 'AB'[i]), h('span.grow', null,
        h('input', box(i, 'label', { maxLength: 40, 'aria-label': `Option ${'AB'[i]}` })),
        h('textarea', box(i, 'task', { rows: 2, 'aria-label': `What the agent does for option ${'AB'[i]}` }))))));
  };
  const steps = () => h('ol.steps.small', null,
    h('li', { class: e.voice ? 'ok' : '' }, h('b', null, 'Record your voice')),
    h('li', { class: e.video ? 'ok' : '' }, h('b', null, 'Save the video')),
    h('li', null, h('b', null, 'Post it yourself'), h('p', null, 'Ask people to reply with A or B.'), e.video && h('a.btn', { href: `/files/${e.video}?download`, download: '' }, icon('down'), 'Save it to this computer')));
  const voting = () => {
    const a = (e.votes.a ?? 0) + (e.site?.votes?.a ?? 0), b = (e.votes.b ?? 0) + (e.site?.votes?.b ?? 0), vote = (k) => h('input', { type: 'number', min: 0, placeholder: k.toUpperCase(), 'aria-label': `Votes for ${k.toUpperCase()}`, required: true, keep: key(k) });
    return h('section', null, h('h3', null, 'Votes'), votesBar(e),
      h('small.muted', null, e.votes_at ? `Counted ${ago(e.votes_at)} by ${e.votes.source}` : 'Your bot counts the replies. Or type them.'),
      e.winner === null && h('form.inline', { onsubmit: act('night/votes', () => ({ a: typed(key('a')), b: typed(key('b')) })) }, vote('a'), vote('b'), h('button.btn', { type: 'submit' }, 'Save')),
      e.site?.votes && h('p.muted', null, `On your website: A ${nf(e.site.votes.a)}, B ${nf(e.site.votes.b)}. They are counted along.`),
      e.winner === null && h('div.acts', null, a !== b ? btn('Close the vote', act('night/close'), { main: true }) : [btn('You decide: A', act('night/close', () => ({ pick: 'a' }))), btn('You decide: B', act('night/close', () => ({ pick: 'b' })))]));
  };
  /** People can vote there too. A new page is looked at first; who won is one press. */
  const onSite = () => {
    const s = e.site, go = () => { d.close(); void site.show(ctx, id); };
    return h('section', null, h('h3', null, 'On your website'), h('p.muted', null, !s ? 'People can watch it there, and vote as well.' : s.over ? 'It says what won.' : s.onSite != null ? 'It is there, and people can vote.' : 'Its page is not published yet.'),
      h('div.acts', null, !s ? btn('Put it on the website', press(async () => { await api('night/site', { id, rev: e.rev }); await ctx.load('site', 'night'); go(); }), { icon: 'link', f: 'epsite' })
        : [e.winner !== null && !s.over && s.state === 'live' && btn('Say there what won', press(async () => { await api('night/tellsite', { id }); await ctx.load('site', 'night'); }, 'It is on its way. About two minutes.'), { main: true, f: 'eptell' }), btn('Its page', go, { quiet: true, f: 'eppage' })]));
  };
  const winner = () => {
    const ps = ctx.S.data.night.projects, o = e.options[e.winner];
    const start = act('night/start', () => { const p = chosen(key('where'), ps, true); return { machine: p?.machine, t3Project: p?.id }; }, 'It is a real task now');
    return h('section', null, h('h3', null, `The winner: ${o.label}`), h('p', null, o.task),
      e.thread_id ? h('p.muted', null, e.task ? `Started. Now: ${e.task.status}. The next episode shows how it went.` : 'Started.')
        : [field('In which project', places(key('where'), ps)), btn('Start it', start, { main: true, disabled: !ps.length })]);
  };
  const saveEdits = press(async () => {
    if (crossed()) { draw(); throw new Error('This episode changed after you began typing. Choose which words to keep first.'); }
    const patch = Object.fromEntries(['beats', 'options'].filter(changed).map((k) => [k, typed(key(k))])), was = snap(['beats', 'options'].map(key), true);
    try { e = await api('night/edit', { id, patch, rev: typed(key('rev'), e.rev) }); } catch (x) { if (x.status === 409) await again().catch(() => undefined); throw x; }
    was.forget();
    dirty() ? setTyped(key('rev'), e.rev) : forget(key('rev'));
    draw();
    void ctx.load('night');
  }, 'Saved');
  const bin = press(async () => {
    const at = { rev: e.rev, takes: e.takes };
    if (!(await confirm('Bin this episode?', `It is gone for good${e.voice || desk?.busy() ? ', with its recording' : ''}.`, 'Bin it'))) return;
    try { await api('night/bin', { id, ...at }); } catch (x) { if (x.status === 409) await again().catch(() => undefined); throw x; }
    forget(...['beats', 'options', 'rev', 'url', 'a', 'b'].map(key));
    desk?.drop();
    d.close();
    void ctx.load('night');
  });
  const foot = h('footer');
  const drawFoot = () => {
    if (closed) return;
    const draft = e.status === 'draft';
    foot.hidden = ['making', 'posted', 'none'].includes(e.status);
    paint(foot, btn('Bin it', bin, { quiet: true }), h('span.grow'),
      crossed() ? h('small.muted', null, 'Choose which words to keep first')
        : dirty() ? [btn('Drop my changes', drop, { quiet: true }), btn('Save changes', saveEdits, { main: true })]
        : draft ? btn('Approve the script and both options', act('night/approve', undefined, 'Approved. Now your voice.'), { main: true })
          : e.status === 'approved' && [btn('Change the script', act('night/reopen')), btn('I posted it', () => { const at = { rev: e.rev, takes: e.takes }; postedDialog(key('url'), (url) => run('night/posted', { url, ...at })); }, { main: !!e.video, disabled: !e.video })]);
  };
  const draw = () => {
    if (closed) return;
    const draft = e.status === 'draft', film = e.beats.length > 0;
    // Nothing to play before there are scenes, and none at all when there was no story.
    if (film) desk ??= videoDesk({
      id, story: { beats: e.beats, title: 'The Night Shift', options: options(), foot: 'A true story. Drawn by code.' }, voice: e.voice, video: e.video, stale: () => e.voiceStale, title: () => `Episode ${e.n}`, at: () => ({ rev: e.rev, takes: e.takes }), refused: again,
      script: () => e.beats.map((b) => b.line).join(' '), locked: () => e.status === 'posted', canVoice: () => e.status === 'approved', done: async (n) => { e = n; draw(); void ctx.load('night'); },
    });
    if (film) desk.set({ beats: beats(), options: options() }, e.voice, e.video);
    paint(body,
      h('header', null, h('span.grow', null, h('h2', null, film || e.status === 'none' ? `Episode ${e.n}: ${e.title}` : `Episode ${e.n}`), h('small', null, e.winner !== null ? 'The vote is closed' : EP[e.status])), h('button.icon', { 'aria-label': 'Close', onclick: d.close }, icon('close'))),
      h('div.cols', { 'data-scroll': 'studio', class: film ? '' : 'one' },
        h('div.show', null, film ? desk.el : e.status === 'making' ? h('div.empty', null, h('b', null, 'An agent is writing it'), h('p', null, 'It reads what finished in your shareable projects. No real story means no episode. You can close this.')) : h('div.empty', null, h('b', null, 'There is no episode here'), h('p', null, e.error ?? 'Nothing came back.'), h('div.acts', null, inT3(e.helper), btn('Close', d.close)))),
        film && h('div.side', null,
          crossed() && clash('episode', both((k) => e[k]), both((k) => typed(key(k))), mineInstead, drop),
          e.voiceStale && e.status === 'approved' && h('div.note', null, 'You changed the script after you recorded your voice. Record it again, or keep it. ', btn('It still fits', act('night/keepvoice'))),
          draft && [optionEditor(), beatsEditor(key('beats'), e.beats, (b) => { put('beats', b); draw(); })],
          e.status === 'approved' && steps(),
          e.status === 'posted' && voting(),
          e.status === 'posted' && e.posted_url && ctx.S.data.site?.site && onSite(),
          e.winner !== null && winner(),
          (e.facts.length || e.unsourced.length) ? facts({ id, sources: e.facts.map((x) => ({ claim: x.shows, quote: x.quote, ok: x.ok })), unsourced: e.unsourced, stand: e.stand }, !draft, act('night/vouch', undefined, 'Marked as checked by you'), dirty()) : null)),
      foot);
    drawFoot();
  };
  onHeld(body, draw);
  draw();
}
