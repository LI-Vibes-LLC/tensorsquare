// Your website: a page goes to a preview first, and it is live only after the owner pressed Publish. The mailbox brings back what visitors wrote.
import { md, png } from './share.js';
import { ago, api, btn, chip, confirm, copy, day, field, forget, h, icon, open, plural, press, sent, setTyped, snap, toast, typed, word } from './ui.js';

const items = (d) => d.site?.items ?? [], site = (d) => d.site?.site ?? null;
/** What a page is waiting for, in words. One this screen does not know yet is shown as it is called, never as nothing. */
const STATE = { draft: 'Not sent yet', sending: 'The preview is being built', preview: 'Waits for your yes', publishing: 'Going live', live: 'Live', leaving: 'Coming down', back: 'Taken back', failed: 'Did not work' };
const busy = (i) => ['sending', 'publishing', 'leaving'].includes(i.state), may = (i, what) => !!i.can?.includes(what);
/** Something about it waits for the owner: a yes, or a look at what went wrong. `error` can stand on a page that is live, too. */
const asks = (i) => !busy(i) && (i.state === 'preview' || i.state === 'failed' || !!i.error), ready = (i) => i.state === 'preview' && may(i, 'publish');
const NEWER = 'The draft in Share has newer words.';
const SECTION = { news: 'News', notes: 'Notes', tests: 'Tests' }, WHAT = { test: 'Model test', board: 'Beat the Market', episode: 'The Night Shift' };
/** What stands on a page that something else in the Square made, and the way there. */
const home = (ctx, i) => ({ test: ['The test', () => void import('./tests.js').then((m) => m.show(ctx, i.id))], board: ['The board', () => ctx.go('learn')], episode: ['The episode', () => void import('./share.js').then((m) => m.episode(ctx, i.id))] })[i.kind];
const short = (url) => String(url).replace(/^https?:\/\//, '').replace(/\/$/, '');
const out = (href, text, f, cls = '') => h(`a.btn${cls}`, { href, target: '_blank', rel: 'noopener noreferrer', 'data-f': f }, text, icon('out'));
const GITHUB = 'https://github.com/settings/personal-access-tokens/new';
const MAY = 'It writes to two folders of one repository, and only when you press: a branch for the preview, and your site itself when you press Publish.';

/* ---- what the rest of the Square shows of it ---- */
export function lights(d, ctx) {
  const s = site(d);
  return [
    ...(s?.trouble ? [{ state: 'need', title: `Your website: ${s.trouble}`, go: () => ctx.go('site') }] : []),
    ...items(d).filter((i) => asks(i) || busy(i)).map((i) => ({ state: asks(i) ? 'need' : 'run', title: `${i.title}. ${i.error ?? STATE[i.state]}`, go: () => show(ctx, i.id) })),
  ];
}
/** In Share: the way to the page, with what waits there. */
export function door(ctx) {
  const d = ctx.S.data, s = site(d), all = items(d), wait = all.filter(asks).length, live = all.filter((i) => i.state === 'live').length;
  if (!d.site?.items) return null;
  const says = !s ? 'Not connected. Pages from here, live when you say so' : s.trouble ? s.trouble : wait ? `${plural(wait, 'page')} ${wait === 1 ? 'needs' : 'need'} you` : live ? `${plural(live, 'page')} live from here` : 'Nothing from here yet';
  return h('button.row.sitedoor', { 'data-f': 'todoor', onclick: () => ctx.go('site') }, h('i.sq', { class: s?.trouble || wait ? 'need' : live ? 'done' : 'off' }), h('span.grow', null, h('b', null, 'Your website'), h('small', null, says)), icon('back', 'turn'));
}
export const needsYou = (d) => !!site(d)?.trouble || items(d).some(asks);
/** The page made from a draft, if there is one that still counts. */
export const pageOf = (d, piece) => items(d).find((i) => i.piece === piece) ?? null;
/** What the server needs to make a page from a draft. A site takes no drawing, so a graphic goes along as a picture made here. */
async function bring(p) {
  const o = { piece: p.id, rev: p.rev };
  if (p.kind !== 'graphic') return o;
  const b = new Uint8Array(await (await png(p)).arrayBuffer());
  let s = '';
  for (let n = 0; n < b.length; n += 30_000) s += String.fromCharCode(...b.subarray(n, n + 30_000));
  return { ...o, picture: `data:image/png;base64,${btoa(s)}` };
}
/** On a draft that is picked or posted. A film is a link on a website, never a file, so a video goes there once it is on YouTube. */
export function toSite(ctx, p, done) {
  if (!site(ctx.S.data) || (p.kind === 'video' && !/youtu\.?be/.test(p.posted_url ?? ''))) return null;
  const i = pageOf(ctx.S.data, p.id);
  if (i) return btn('Its page', () => { done?.(); void show(ctx, i.id); }, { f: 'itspage', icon: 'link' });
  return btn('Put it on the website', press(async () => { const r = await api('site/page', await bring(p)); done?.(); await show(ctx, r.id); toast('A page was made from it. Nothing is online yet.'); }), { f: 'tosite', icon: 'link' });
}
/** On one that is posted: where it stands on the website, or the way there. */
export function itsPage(ctx, p, done) {
  const i = pageOf(ctx.S.data, p.id), to = toSite(ctx, p, done);
  return to && h('section', null, h('h3', null, 'On your website'), i && h('p', null, i.state === 'live' ? `Live since ${day(i.publishedAt ?? i.updatedAt)}.` : `${STATE[i.state] ?? i.state}.`), h('div.acts', null, i?.url && out(i.url, 'Open the page', 'sitepage'), to));
}
/** Opens the page on one thing, and stands there. */
export async function show(ctx, id) {
  ctx.go('site');
  await ctx.load('site');
  // A window that just closed gives the keyboard back first.
  await new Promise((r) => setTimeout(r));
  const r = [...document.querySelectorAll('[data-row]')].find((e) => e.dataset.row === `si:${id}`);
  if (!r) return;
  r.tabIndex = -1;
  r.focus();
  r.scrollIntoView({ block: 'nearest' });
}

/* ---- the page ---- */
function line(d) {
  const s = site(d), all = items(d), n = (f) => all.filter(f).length, wait = n(ready), bad = n(asks) - wait, going = n(busy);
  if (!s) return ['Run your website from here.', 'Three steps, once.'];
  return [s.trouble ? 'Your site needs a look.' : s.speaks ? 'Your site is live.' : 'Your site is connected.',
    wait ? `${word(wait)} ${wait === 1 ? 'page is' : 'pages are'} ready.` : bad ? `${word(bad)} ${bad === 1 ? 'page needs' : 'pages need'} you.` : going ? 'Something is on its way.' : s.speaks ? 'Nothing waits for you.' : 'You can prepare pages.', wait + bad > 0];
}
export function page(ctx) {
  const d = ctx.S.data, s = site(d);
  if (!d.site?.items) return h('p.muted', null, ctx.S.fail?.site ?? 'Loading');
  const [a, b, need] = line(d);
  return h('div.loop-page', null,
    h('header.loophead', null, h('button.icon', { 'aria-label': 'Back to Share', onclick: () => ctx.go('share') }, icon('back')), h('h1.grow', null, a, ' ', h('em', { class: need ? 'need' : '' }, b)), s && out(s.address, short(s.address), 'visit', '.quiet')),
    s ? h('div.split', null, h('div.sitemain', null, pages(ctx, s)), h('aside', null, wrong(ctx, s), mailbox(ctx, s))) : first(ctx));
}
function pages(ctx, s) {
  const all = items(ctx.S.data), of = (f) => all.filter(f), [top, ...more] = of((i) => i.state === 'preview' || i.state === 'failed').sort((a, b) => ready(b) - ready(a) || a.updatedAt - b.updatedAt);
  const list = (title, l, one) => l.length > 0 && h('section', null, h('h3.sec', null, title), h('ul.rows', null, l.map((i) => one(ctx, s, i))));
  if (!all.length) return h('div.empty', null, h('b', null, 'No page from here yet'), h('p', null, 'Pick an article, a post or a graphic in Share and press “Put it on the website”. You see it on a preview address first.'), btn('Go to Share', () => ctx.go('share'), { main: true }));
  return [top && card(ctx, s, top), more.length > 0 && h('ul.rows', null, more.map((i) => row(ctx, s, i))), list('Under way', of(busy), row), list('Not sent yet', of((i) => i.state === 'draft'), row), list('Live', of((i) => i.state === 'live'), row), list('Taken back', of((i) => i.state === 'back'), row), list('Something else', of((i) => !STATE[i.state]), row)];
}
/** Every press names the version that was on the screen. The server refuses it on any other, and then the page shows what is there now. */
const act = (ctx, path, i) => async () => {
  try {
    let v = i;
    // The server takes the newer words of a draft by itself. A newer picture it cannot draw, so that one is brought along.
    if (path === 'send' && i.stale) { const p = await api(`piece?id=${encodeURIComponent(i.piece)}`); if (p.kind === 'graphic') v = await api('site/page', await bring(p)); }
    await api(`site/${path}`, { id: v.id, rev: v.rev });
  } catch (e) { if (e.status === 409) await ctx.load('site'); throw e; }
  await ctx.load('site');
};
const YES = { live: 'Live in about two minutes. One press takes it back.', wait: 'Publishing starts when your site knows the Square.' };
const WENT = 'It is on its way. The page is gone in about two minutes.';
const SOON = { send: 'The preview is being built. It takes a minute or two.', publish: 'It is on its way. About two minutes.', back: 'It is on its way. Your site is as it was before in about two minutes.' };
/** What can be pressed now, the first one first. The server says what makes sense, and here it gets its words. */
function acts(ctx, s, i, main) {
  const go = (path, label, o = {}) => btn(label, press(act(ctx, path, i), path === 'back' && ['revealed', 'closed'].includes(i.was) ? WENT : SOON[path]), { f: `${path}:${i.id}`, ...o }), again = i.state === 'failed' ? i.can?.[0] : null, on = i.onSite != null;
  const bin = press(async () => { if (await (on ? confirm('Drop this change?', 'The page that is on your site stays as it is.', 'Drop it') : confirm('Throw this page away?', `The page and its preview are gone.${i.piece ? ' The draft in Share stays.' : ''}`, 'Throw it away'))) await act(ctx, 'drop', i)(); });
  const wait = { disabled: !s.speaks, title: s.speaks ? undefined : YES.wait };
  return [
    may(i, 'publish') && go('publish', again === 'publish' ? 'Try again' : 'Publish', { main, ...wait }),
    again === 'back' && go('back', 'Try again', { main }),
    (may(i, 'send') || (i.state === 'live' && i.stale)) && go('send', i.state === 'draft' ? 'Make the preview' : again === 'send' ? 'Try again' : i.state === 'live' ? 'Make a preview' : 'Make a new preview', { main: main && (!again || again === 'send') }),
    i.previewUrl && !busy(i) && out(i.previewUrl, 'See the preview', `pre:${i.id}`), i.url && !busy(i) && out(i.url, 'Open the page', `url:${i.id}`, i.previewUrl ? '.quiet' : ''),
    home(ctx, i) && !busy(i) && btn(...home(ctx, i), { quiet: true, f: `hm:${i.id}` }),
    may(i, 'edit') && i.kind !== 'board' && !(home(ctx, i) && on) && btn(home(ctx, i) ? 'Change its address' : 'Change it', () => changeDialog(ctx, i), { quiet: true, f: `ch:${i.id}` }),
    may(i, 'back') && again !== 'back' && go('back', i.state === 'live' ? 'Take it back' : 'Take the live one back', { quiet: true, icon: 'undo' }),
    may(i, 'drop') && !(main && ready(i) && !on) && btn(on ? 'Drop the change' : 'Throw it away', bin, { quiet: true, f: `drop:${i.id}` }),
  ];
}
/** Where it is or will be, as far as anybody knows: only the site itself says under which address it shows a page. */
const where = (s, i) => { const p = i.url ? short(i.url) : i.previewUrl && new URL(i.previewUrl).pathname !== '/' ? short(s.address + new URL(i.previewUrl).pathname) : null; return p && p !== short(s.address) ? p : null; };
/** The one that waits for a yes, with a real look at it. */
function card(ctx, s, i) {
  return h('section.card.alert.yes', { 'data-row': `si:${i.id}`, 'data-ask': true },
    h('header', null, h('span.eyebrow', null, `For ${short(s.address)}`), chip(STATE[i.state], 'need')),
    h('h2', null, i.title), look(ctx, i), i.error && h('p.badtext', null, i.error), i.stale && h('p.note', null, NEWER, ' Make the preview again to take them.'),
    h('div.chips', null, chip(WHAT[i.kind] ?? SECTION[i.section] ?? 'Page'), chip(where(s, i) ?? `…/${i.slug}`), i.onSite != null && chip('A newer version of a page that is on your site'), votes(i)),
    h('footer', null, acts(ctx, s, i, true), ready(i) && h('small.muted', null, s.speaks ? YES.live : YES.wait)));
}
const flat = (t) => t.replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
/** The picture that goes along, or the first lines. The words are in the draft it was made from; when that has newer ones, or is gone, the summary has to do. */
function look(ctx, i) {
  // Reasons that a model or an agent wrote are read here before they are public.
  if (i.guesses) return [i.summary && h('p.lead', null, i.summary), i.guesses.map((c) => h('div', null, h('b', null, c.what), h('ul.plainlist', null, c.guesses.map((g) => h('li', null, `${g.who}, ${day(`${g.day}T12:00:00Z`)}`, g.because && `: ${g.because}`)))))];
  if (i.picture) return h('div.sitelook', null, h('img', { src: `/files/${i.picture}`, alt: '' }));
  const p = !i.stale && ctx.S.data.share?.pieces?.find((x) => x.id === i.piece), text = p?.kind === 'article' ? p.body.markdown.split(/\n{2,}/).filter((b) => b.trim() && !b.startsWith('# ') && flat(b) !== i.summary).slice(0, 4).join('\n\n') : p?.body?.text ?? '';
  return [i.summary && h('p.lead', null, i.summary), text && flat(text) !== i.summary && h('div.sitelook.words', null, md(text))];
}
const votes = (i) => { const v = i.votes; return v && typeof v === 'object' && h('span.chip', null, Object.entries(v).filter(([k, n]) => k !== 'id' && Number.isFinite(n)).map(([k, n]) => (k === 'tie' ? plural(n, 'tie') : `${k.toUpperCase()} ${n}`)).join(', ')); };
function row(ctx, s, i) {
  const on = i.onSite != null, at = where(s, i) ?? `${WHAT[i.kind] ?? SECTION[i.section] ?? 'Page'}, …/${i.slug}`;
  const says = busy(i) ? `${STATE[i.state]}. It began ${ago(i.updatedAt)}` : i.state === 'live' ? `${at}, since ${day(i.publishedAt ?? i.updatedAt)}` : i.state === 'back' ? (on ? 'The version before it is on your site' : `Taken back ${ago(i.updatedAt)}. It is not on your site any more`) : on ? `${i.state === 'draft' ? '' : `${STATE[i.state] ?? i.state}. `}A change to a page that is on your site. Nobody sees it there yet` : i.state === 'draft' ? at : `${STATE[i.state] ?? i.state}. ${at}`;
  return h('li.said', { 'data-row': `si:${i.id}`, 'data-ask': asks(i) }, h('i.sq', { class: asks(i) ? 'need' : busy(i) ? 'run' : i.state === 'live' ? 'done' : 'off' }), h('div.grow', null, h('b', null, i.title), h('small', null, says), i.error && h('p.badtext', null, i.error), i.stale && !busy(i) && h('p.muted', null, NEWER), votes(i), h('div.acts', null, acts(ctx, s, i, false))));
}
/** The words of the page itself. A change makes a new version, and that one is looked at before it is live. */
function changeDialog(ctx, i) {
  const k = (n) => `si:${i.id}:${i.rev}:${n}`, own = !!WHAT[i.kind], F = own ? ['slug'] : ['title', 'summary', 'slug', 'section'], all = F.map(k), now = (n) => typed(k(n), i[n] ?? '');
  const p = ctx.S.data.share?.pieces?.find((x) => x.id === i.piece);
  open((close) => h('form.pad', { onsubmit: press(async () => {
    const was = snap(all);
    /** This window is about one version of the page. What was typed goes along to the version that is there now, in a window of its own. */
    const onto = async () => {
      await ctx.load('site');
      const n = items(ctx.S.data).find((x) => x.id === i.id);
      if (!n || n.rev === i.rev) return;
      for (const x of F) { const v = typed(k(x), null); if (v !== null) setTyped(`si:${i.id}:${n.rev}:${x}`, v); }
      forget(...all);
      close();
      changeDialog(ctx, n);
    };
    let r;
    try { r = await api('site/edit', { id: i.id, rev: i.rev, slug: now('slug').trim(), ...(own ? {} : { title: now('title').trim(), summary: now('summary').trim(), section: now('section') }) }); } catch (e) { if (e.status === 409) await onto(); throw e; }
    if (!was.forget()) { await onto(); return void toast('Saved as it was when you pressed. What you typed since is still here.'); }
    close();
    await ctx.load('site');
    toast(r.rev === i.rev ? 'Nothing changed.' : 'Saved. Look at the preview before you publish.');
  }) },
  h('h2', null, 'Change this page'), h('p.muted', null, i.url ? 'The page that is live stays as it is until you publish the new one.' : 'Nothing goes online by this.'),
  !own && field('Title', h('input', { keep: k('title'), value: i.title, required: true, maxLength: 160 })),
  !own && field('In a sentence or two', h('textarea', { keep: k('summary'), value: i.summary ?? '', rows: 3, maxLength: 400 }), 'It stands under the title and in search results.'),
  h('div.two', null, field('End of its address', h('input', { keep: k('slug'), value: i.slug, required: true, maxLength: 60, pattern: '[a-z0-9]+(-[a-z0-9]+)*', autocapitalize: 'off', spellcheck: false }), i.url ? 'Links to the old address stop working.' : 'Small letters, numbers and dashes.'),
    !own && field('Where on your site', h('select', { keep: k('section'), value: i.section }, Object.entries(SECTION).filter(([v]) => v !== 'tests' || i.section === v).map(([v, n]) => h('option', { value: v }, n))))),
  p && h('p.muted', null, 'The text comes from the draft. ', h('button.plain', { type: 'button', onclick: () => { close(); ctx.openPiece(p.id); } }, 'Open it in Share')),
  h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Save'), btn('Cancel', () => { forget(...all); close(); }, { quiet: true }))), { label: 'Change this page' });
}

/* ---- at the side ---- */
const NOTE = 'Our website is run from a TensorSquare now. It writes JSON files to src/data/square/ and pictures to public/square/ in this repository. Please make the site show them, publish /square.json, and add the mailbox. Everything is explained in site-kit/README.md of TensorSquare, with the functions to copy and one example of each file.';
/** What is not right yet, each with the one thing to do about it. */
function wrong(ctx, s) {
  const l = [
    s.trouble && [s.trouble, ...(s.troubleAt === 'mailbox' && s.mailKey === 'made' && !/address/.test(s.trouble) ? ['Make a new key', () => mailKey(ctx, s)] : ['Look at the connection', () => connectDialog(ctx)])],
    !s.hasKey && ['There is no GitHub key here, so nothing can be sent.', 'Add the key', () => connectDialog(ctx)],
    !s.speaks && ['Your site does not know the Square yet. You can prepare pages. Publishing starts when your site is ready.', 'Copy a note for its builder', () => copy(NOTE, 'Copied. Send it to whoever builds your site.')],
  ].filter(Boolean);
  return l.length > 0 && h('section.card.alert.wrong', null, h('h3', null, 'Not right yet'), l.map(([text, label, go], n) => h('div.fixit', null, h('p', null, text), btn(label, go, { f: `fix${n}` }))));
}
const fresh = (d) => (d.hear?.heard ?? []).filter((x) => x.platform === 'site' && x.status === 'new');
function mailbox(ctx, s) {
  const l = fresh(ctx.S.data), wishes = l.filter((x) => x.kind === 'request'), mail = l.filter((x) => x.kind !== 'request');
  const line = (all, one) => all.length > 0 && h('li', null, h('button.row', { 'data-f': `mail:${one}`, onclick: () => ctx.go('hear') }, h('i.sq.need'), h('span.grow', null, h('b', null, `${all.length} new ${all.length === 1 ? one : `${one}s`}`), h('small', null, `“${all[0].text.split('\n')[0].slice(0, 80)}${all[0].text.split('\n')[0].length > 80 ? '…' : ''}”`)), icon('back', 'turn')));
  const collect = press(async () => { await api('site/collect', {}); await ctx.load('site', 'hear'); toast(ctx.S.data.site?.site?.mailKey === 'works' ? 'Collected' : 'Your site has not taken the key yet.'); });
  return h('section.card', null, h('header', null, h('h3', null, 'The mailbox'), h('small.muted', null, s.mailAt ? `Collected ${ago(s.mailAt)}` : s.mailKey === 'none' ? 'Closed' : 'Never collected yet')),
    s.mailKey === 'none' ? [h('p', null, 'What visitors write on your site comes here, once your site has a key for it.'), h('div.acts', null, btn('Make the key', () => mailKey(ctx, s), { main: true, f: 'mailkey' }))]
      : [s.mailKey === 'made' && h('p', null, 'The key is made. The mailbox opens when your site has it.'),
        h('ul.rows', null, line(mail, 'message'), line(wishes, 'request'), s.mailKey === 'works' && !l.length && h('li.said', null, h('i.sq.off'), h('div.grow', null, h('b', null, 'Nothing new'), h('small', null, 'It looks by itself'))),
          Number.isFinite(s.signups) && h('li.said', null, h('i.sq.done'), h('div.grow', null, h('b', null, s.signups ? `${plural(s.signups, 'person', 'people')} on the news list` : 'Nobody on the news list yet'), h('small', null, 'The addresses stay on your site')))),
        h('div.acts', null, btn('Collect now', collect, { f: 'collect' }), s.mailKey === 'made' && btn('Make a new key', () => mailKey(ctx, s), { quiet: true, f: 'mailkey' }))]);
}

/* ---- connecting ---- */
// The GitHub key is never written down in this browser. It stays in this page's memory until it was sent, so a redraw does not empty the box.
let secret = '';
addEventListener('unpaired', () => { secret = ''; });
const BOX = ['repo', 'address', 'preview'], key = (n) => `site:${n}`;
const boxes = (s) => [
  field('Its repository on GitHub', h('input', { keep: key('repo'), value: s?.repo ?? '', required: true, placeholder: 'you/your-site', autocapitalize: 'off', spellcheck: false, autocomplete: 'off' })),
  field('Its address', h('input', { keep: key('address'), value: s?.address ?? '', type: 'url', required: true, placeholder: 'https://your-site.com' })),
  field('Its preview address', h('input', { keep: key('preview'), value: s?.preview ?? '', required: true, placeholder: 'your-site.pages.dev', autocapitalize: 'off', spellcheck: false, autocomplete: 'off' }), 'On Cloudflare Pages: your project’s pages.dev address. Elsewhere: the address of a preview, with {branch} where the name of the branch stands.')];
const secretBox = (o = {}) => h('input', { type: 'password', autocomplete: 'off', placeholder: 'github_pat_', 'aria-label': 'GitHub key', 'data-f': 'sitekey', value: secret, required: o.required, oninput: (e) => { secret = e.target.value; } });
const howKey = () => h('ul.plainlist', null, h('li', null, 'Repository access: “Only select repositories”, and pick this one.'), h('li', null, 'Permissions: Contents, “Read and write”. Nothing else. GitHub adds Metadata by itself.'), h('li', null, 'Give it an end date. The Square tells you when it has run out.'));
/** `s`: what is connected now. A box nobody touched keeps what is there. */
const send = (ctx, s, done) => press(async () => {
  const of = (n) => String(typed(key(n), s?.[n] ?? '')).trim(), was = snap(BOX.map(key)), its = secret;
  await api('site/connect', { repo: of('repo').replace(/^https?:\/\/github\.com\//i, '').replace(/(\.git)?\/?$/, ''), address: of('address').replace(/\/+$/, ''), preview: of('preview').replace(/^https:\/\/([a-z0-9-]+\.pages\.dev)\/*$/i, '$1'), key: its.trim() });
  if (secret === its) { secret = ''; sent(was, done); } else toast('Connected with the key as it was when you pressed. The one you typed since is still here.');
  await ctx.load('site');
}, 'Connected');
/** The first time: three steps, on the page itself. */
function first(ctx) {
  return h('div.split', null, h('div.sitemain', null, ctx.S.demo && h('p.muted', null, 'The demo cannot be connected to a real site.'), h('form', { onsubmit: send(ctx, null) }, h('ol.steps', null,
    h('li', null, h('b', null, 'Say which site it is'), h('div.sitebox', null, boxes(null))),
    h('li', null, h('b', null, 'Give it a key to that one repository'), h('p', null, 'Make a fine-grained key on GitHub that can touch nothing else.'), howKey(), out(GITHUB, 'Make one on GitHub', 'ghkey'), secretBox({ required: true }), h('button.btn.main', { type: 'submit', disabled: ctx.S.demo }, 'Connect')),
    h('li.later', null, h('b', null, 'Open the mailbox'), h('p', null, 'Once it is connected, the Square makes a second key, for your site. Then what visitors write comes to Hear.'))))),
  h('aside', null, h('section.card', null, h('h3', null, 'What it may do'), h('p', null, MAY), h('p', null, 'It takes your press, in a browser that you let in, or your yes to your own agent for that very page. No bot can.')), h('section.card', null, h('h3', null, 'What your site needs'), h('p', null, 'It has to be built from a GitHub repository, and it has to show what the Square puts there. The kit for that is free.'), h('div.acts', null, btn('Copy a note for its builder', () => copy(NOTE, 'Copied. Send it to whoever builds your site.'), { f: 'note' })))));
}
/** The same boxes later, for a new key or another address. */
function connectDialog(ctx) {
  const s = site(ctx.S.data);
  open((close) => h('form.pad', { onsubmit: send(ctx, s, close) }, h('h2', null, 'The connection'), boxes(s), h('div.field', null, h('span', null, s.hasKey ? 'A new GitHub key' : 'The GitHub key'), secretBox({ required: !s.hasKey }), h('small', null, s.hasKey ? 'Leave it empty to keep the one it has.' : 'It can touch this one repository and nothing else.')), h('details', { 'data-f': 'howkey' }, h('summary', null, 'How to make one'), howKey(), out(GITHUB, 'Make one on GitHub', 'ghkey')),
    h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Save'), btn('Cancel', () => { secret = ''; forget(...BOX.map(key)); close(); }, { quiet: true }))), { label: 'The connection', onclose: () => { secret = ''; } });
}
/** The key for the mailbox is on the screen once. A new one ends the old one, so that is said first. */
async function mailKey(ctx, s) {
  if (s.mailKey !== 'none' && !(await confirm('Make a new key?', 'The one your site has now stops working. Nothing is lost: mail waits on your site until the new key is there.', 'Make a new key'))) return;
  let r;
  try { r = await api('site/mailkey', {}); } catch (e) { return toast(e.message, true); }
  open((close) => h('div.pad', null, h('h2', null, 'Copy this now'), h('p', null, 'It is shown once. Treat it like a password.'), h('pre.token', null, r.key), h('div.acts', null, btn('Copy the key', () => copy(r.key, 'Copied. Paste it straight where it belongs.'), { icon: 'copy', main: true })),
    h('ol.steps.small', null, h('li', null, h('b', null, 'Put it in your site’s hosting'), h('p', null, 'As a secret with the name ', h('code', null, 'SQUARE_KEY'), ', for the live site. On Cloudflare Pages: your project, Settings, Variables and Secrets, Production.')), h('li', null, h('b', null, 'Build the site once more'), h('p', null, 'A new secret counts from the next build.')), h('li', null, h('b', null, 'Press “Collect now” here'), h('p', null, 'Then you see whether it works.'))),
    h('div.acts', null, btn('I have it', close))), { label: 'The key for the mailbox', onclose: () => void ctx.load('site') });
}
/** The card in Settings. */
export function siteCard(ctx) {
  const d = ctx.S.data;
  if (!d.site?.items) return null;
  const s = site(d);
  return h('section.card', null, h('header', null, h('h2', null, 'Your website'), s ? chip(s.trouble ? 'Needs a look' : s.speaks ? 'Connected' : 'Waits for your site', s.trouble ? 'need' : s.speaks ? 'ok' : '') : null),
    !s ? [h('p.muted', null, 'Publish pages from Share, and get what visitors write. For any site that is built from a GitHub repository.'), h('div.acts', null, btn('Connect it', () => ctx.go('site'), { icon: 'plus', f: 'siteconnect' }))]
      : [h('p', null, `${short(s.address)}, built from ${s.repo}. `, s.trouble && h('span.badtext', null, s.trouble)), h('p.muted', null, `${MAY} The keys stay on this machine, outside every backup.`),
        h('div.acts', null, btn('Change it or its key', () => connectDialog(ctx), { f: 'sitechange' }), btn(s.mailKey === 'none' ? 'Make the mailbox key' : 'New mailbox key', () => mailKey(ctx, s), { f: 'sitemail' }),
          btn('Disconnect', press(async () => { if (!(await confirm('Disconnect your website?', 'Your site stays as it is, with every page on it. The Square forgets both keys and collects nothing more.', 'Disconnect'))) return; await api('site/disconnect', {}); await ctx.load('site'); toast('Disconnected. Delete the key on GitHub too.'); }), { quiet: true, f: 'siteoff' }))]);
}
