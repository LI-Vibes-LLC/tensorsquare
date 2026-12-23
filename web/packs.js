// Feedback for an app you use: up to three small ideas in one silent video, with the post and the first reply. You send it yourself.
import { letters } from './story.js';
import { BOX, draw, fit, FPS, H, ready, timeline, W } from './stage.js';
import { ago, api, btn, chip, confirm, copy, field, forget, h, icon, open, paint, plural, press, sent, setTyped, snap, start, toast, typed, upright } from './ui.js';

const all = (d) => d.packs?.packs ?? [], out = (p) => !!p.posted_at, CAME = { '': 'No word yet', agreed: 'They said yes', building: 'Being built', shipped: 'Shipped', no: 'They said no' };
const PILL = { '': 'The better way', Today: 'Today', Settings: 'Settings' }, DO = { click: 'Click', double: 'Double-click', right: 'Right-click', move: 'Only point at it' };
const act = (ctx, path, p, more = {}) => async () => {
  try { return await api(`packs/${path}`, { id: p.id, rev: p.rev, ...more }); } catch (e) { if (e.status === 409) await ctx.load('packs'); throw e; } finally { void ctx.load('packs'); }
};
const nameOf = (i) => i.title.filter(Boolean).join(' ') || i.line, latest = (ctx, p) => all(ctx.S.data).find((x) => x.id === p.id) ?? p;
/** The same words as in the list of what is missing (src/square/packs.ts). */
const READ = 'I read them. Nobody is building it yet';

/* ---- forms, and what was typed in them ---- */
/** The boxes of one form. `now`: what stands in the Square, by name. With the first key it is kept beside what is typed, so that a change from elsewhere is seen and not written over unread. */
function boxes(prefix, now) {
  const k = (n) => `${prefix}:${n}`, names = Object.keys(now), was = typed(k('was'), null), as = JSON.stringify;
  return { k, was, keys: [...names, 'was'].map(k), read: (n) => typed(k(n), now[n]), began: () => start(k('was'), now), other: was ? names.filter((n) => typed(k(n), null) !== null && as(was[n]) !== as(now[n]) && as(typed(k(n))) !== as(now[n])) : [] };
}
/** Said above a form whose words were typed over something that is different by now. `says`: how each box is called and what is in it. The keyboard begins on the note, and not on the button that drops the words. */
const differs = (b, says, afresh) => b.other.length > 0 && h('div.note.differs', { role: 'status', tabIndex: -1, autofocus: true }, h('div.grow', null, h('b', null, 'This changed somewhere else after you typed here'), h('ul.plainlist', null, b.other.map((n) => h('li', null, says(n)))), h('small', null, 'Your words are in the boxes. “Keep it” puts them in the place of these.')), btn('Take what is there now', () => { forget(...b.keys); afresh(); }, { f: 'afresh' }));
/** Sends a form. If there is a newer version by now, the window opens again on that one, with everything that was typed still in it. */
async function send(ctx, path, p, body, again) {
  try { return await act(ctx, path, p, body)(); } catch (e) {
    const n = e.status === 409 && latest(ctx, p);
    if (!n || n.rev === p.rev) throw e;
    if (out(n) && !out(p)) throw new Error('It went out meanwhile, so it stays as it is. Your words are still here, to copy.');
    if (again(n) === false) throw new Error('That idea was taken out meanwhile. Your words are still here, to copy.');
    throw e;
  }
}

/* ---- what the rest of the Square shows of it ---- */
export const lights = (d, ctx) => all(d).filter((p) => p.ideas.length).map((p) => ({ state: out(p) ? (p.ideas.some((i) => i.came === 'building') ? 'run' : 'done') : p.missing.length ? 'run' : 'need', title: `Feedback for ${p.app}. ${out(p) ? 'It is out' : p.missing.length ? `${p.missing.length} to do` : 'Ready to post'}`, go: () => ctx.go('packs') }));
export function door(ctx) {
  const d = ctx.S.data, l = all(d), now = l.find((p) => !out(p)), s = score(l);
  if (!d.packs?.packs) return null;
  return h('button.row.sitedoor', { 'data-f': 'topacks', onclick: () => ctx.go('packs') }, h('i.sq', { class: now ? (now.missing.length ? 'run' : 'need') : l.length ? 'done' : 'off' }), h('span.grow', null, h('b', null, 'Feedback for an app you use'), h('small', null, now ? `${now.app}: ${now.missing.length ? `${now.missing.length} to do` : 'ready to post'}` : s.out ? `${s.shipped} of ${s.out} shipped` : 'Three small ideas, one silent video')), h('span.turn', null, icon('turn')));
}
/** How many of the ideas that went out were built. */
export function score(l) {
  const ideas = l.filter(out).flatMap((p) => p.ideas);
  return { out: ideas.length, shipped: ideas.filter((i) => i.came === 'shipped').length };
}

/* ---- the page ---- */
export function page(ctx) {
  const d = ctx.S.data, l = all(d), now = l.filter((p) => !out(p)), past = l.filter(out), s = score(l);
  if (!d.packs?.packs) return h('p.muted', null, ctx.S.fail?.packs ?? 'Loading');
  const [a, b] = now.length && !now[0].missing.length && now[0].ideas.length ? ['Ready to post.', 'Read it once more.'] : s.out ? [`${s.shipped} of ${s.out} shipped.`, now.length ? 'The next one is under way.' : ''] : ['Make an app you use better.', 'Three small ideas, one silent video.'];
  return h('div.loop-page', null,
    h('header.loophead', null, h('button.icon', { 'aria-label': 'Back to Share', onclick: () => ctx.go('share') }, icon('back')), h('h1.grow', null, a, ' ', h('em', null, b)), btn('New feedback', () => begin(ctx), { main: !now.length, icon: 'plus', f: 'newpack' })),
    h('div.split', null,
      h('div.sitemain', null, now.map((p) => card(ctx, p)),
        !now.length && h('div.empty', null, h('b', null, past.length ? 'Nothing under way' : 'No feedback yet'), h('p', null, 'Something small in an app annoys you every day. Show it as it is, then as it could be, in ten seconds. That gets read. A long text does not.'), btn(past.length ? 'Start the next one' : 'Start the first one', () => begin(ctx), { main: true, f: 'firstpack' })),
        past.length > 0 && h('section', null, h('h3.sec', null, 'Out there'), h('ul.rows', null, past.map((p) => gone(ctx, p))))),
      h('aside', null, h('section.card', null, h('h3', null, 'What gets built'), h('ul.plainlist', null, ['It fits in one line.', 'You hit it yourself, this week.', 'You tried to show that it is not so, and it still was.', 'Nobody is on it already.', 'It takes nothing away from anybody.', 'You offer to build it, once. No reminders.'].map((x) => h('li', null, x)))),
        h('section.card', null, h('h3', null, 'Before you send it'), h('p.muted', null, 'Read how the project wants to be helped. Many want bugs fixed and take ideas only as a discussion. No names, prices or private work in the pictures. The Square posts nothing and writes nothing on GitHub.')))));
}
function begin(ctx) {
  const F = ['pack:app', 'pack:repo'];
  open((close) => h('form.pad', { onsubmit: press(async () => { const was = snap(F); await api('packs/make', { app: typed(F[0]).trim(), repo: typed(F[1]).trim() }); sent(was, close); await ctx.load('packs'); }) },
    h('h2', null, 'Which app is it for?'), field('Its name', h('input', { keep: F[0], required: true, placeholder: 'T3 Code', autocomplete: 'off' })), field('Where it is on GitHub (optional)', h('input', { keep: F[1], placeholder: 'owner/name', autocomplete: 'off', spellcheck: false }), 'Then the Square can look for what is there already.'),
    h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Start'), btn('Cancel', close, { quiet: true }))), { label: 'New feedback' });
}
function card(ctx, p) {
  const left = p.missing, all_ = left.filter((m) => !m.idea);
  return h('section.card.pack', { 'data-row': `pk:${p.id}` },
    h('header', null, h('h2', null, p.app), chip(left.length ? `${left.length} to do` : 'Ready to post', left.length ? '' : 'need')),
    film(ctx, p, left.length > 0),
    p.ideas.map((i, n) => idea(ctx, p, i, n, p.missing.filter((m) => m.idea === i.id))),
    all_.length > 0 && h('ul.plainlist', null, all_.map((m) => h('li', null, m.what))),
    p.ideas.length < 3 && h('form.inline', { onsubmit: press(async () => { const k = `pk:${p.id}:new`, was = snap([k]); await act(ctx, 'add', p, { line: typed(k).trim() })(); was.forget(); }) }, h('input', { keep: `pk:${p.id}:new`, required: true, maxLength: 160, placeholder: p.ideas.length ? 'Another small thing, in one line' : 'What annoys you, in one line', 'aria-label': 'What annoys you, in one line', autocomplete: 'off' }), h('button.btn', { type: 'submit', 'data-f': `add${p.id}` }, 'Add it')),
    p.ideas.length > 0 && words(p, left.length > 0),
    left.length > 0 && p.ideas.length > 0 && h('small', null, 'You can copy, save and post it once nothing is left to do.'),
    h('footer', null, btn('I posted it', () => posted(ctx, p), { main: !left.length, disabled: left.length > 0, f: `out${p.id}` }), btn('Who and what', () => who(ctx, p), { quiet: true, f: `who${p.id}` }), bin(ctx, p, 'Its words and pictures go too.')));
}
const bin = (ctx, p, goes) => btn('Throw it away', press(async () => { if (await confirm('Throw this feedback away?', goes, 'Throw it away')) await act(ctx, 'bin', p)(); }), { quiet: true, f: `bin${p.id}` });
/** The post and the reply. `shut`: they cannot be copied now. */
const words = (p, shut) => h('div.packwords', null,
  h('div', null, h('small', null, `The post, ${plural(p.post.length, 'character')}`), h('p.lines', null, p.post), p.post.length > 280 && h('small', null, 'More than 280. X takes it only from an account that may write longer posts. With any other one, make it shorter.'), btn('Copy the post', () => copy(p.post), { icon: 'copy', f: `cp${p.id}`, disabled: shut })),
  p.reply && h('div', null, h('small', null, 'Your first reply, right under it. Links go here'), h('p.lines', null, p.reply), btn('Copy the reply', () => copy(p.reply), { icon: 'copy', f: `cr${p.id}`, disabled: shut })));

/* ---- one idea ---- */
function idea(ctx, p, i, n, left) {
  return h('div.vsbox', { 'data-row': `pi:${i.id}` },
    h('div.vshead', null, h('b.letter', null, i.bug ? '!' : n + 1), h('div.grow', null, h('b', null, nameOf(i)), h('small', null, [i.bug ? 'A bug' : 'An idea', i.refs.map((r) => `#${r}`).join(', ')].filter(Boolean).join(', '))), btn('Change it', () => edit(ctx, p, i), { f: `ed${i.id}` })),
    h('div.scenes', null, i.beats.map((b, k) => scene(ctx, p, i, b, k))),
    left.length > 0 && h('ul.plainlist', null, left.map((m) => h('li', null, m.what))),
    p.repo && found(ctx, p, i, left.some((m) => m.on === 'look')));
}
function scene(ctx, p, i, b, k) {
  const pic = (side, label) => h('div.scenepic', null, b[side]
    ? h('button', { type: 'button', 'data-f': `${side}${i.id}${k}`, 'aria-label': `${label}. ${side === 'shot' ? 'Press to show where the pointer goes' : 'Press to change it'}`, onclick: () => (side === 'shot' ? point(ctx, p, i, b) : pick(ctx, p, i, b, side)) }, h('img', { src: `/files/${b[side]}`, alt: '' }), side === 'shot' && b.x !== null && h('i.tapmark', { vars: { '--x': `${b.x * 100}%`, '--y': `${b.y * 100}%` } }))
    : h('button.add', { type: 'button', 'data-f': `${side}${i.id}${k}`, onclick: () => pick(ctx, p, i, b, side) }, icon('plus'), label));
  return h('figure.scene', null, h('figcaption', null, chip(PILL[b.pill], b.pill === 'Today' ? 'need' : ''), h('span', null, b.say.replace(/\*\*/g, '') || 'No words yet')), h('div.scenepics', null, pic('shot', 'Before the press'), pic('to', 'After the press')));
}
/** Ideas that were looked for since this page was opened. What came back is not folded away under the owner's eyes. */
const lately = new Set();
/** What is there already. Strangers wrote these titles. It stays unfolded until it is dealt with. */
function found(ctx, p, i, asks) {
  const k = `pi:${i.id}:q`, l = i.looked;
  return h('details', { 'data-f': `look${i.id}`, open: asks || lately.has(i.id) }, h('summary', null, l ? `GitHub: ${l.hits.length ? plural(l.hits.length, 'thing') : 'nothing'} for “${l.words}”, ${ago(l.at)}` : 'Is it there already?'),
    h('form.inline', { onsubmit: press(async () => { const was = snap([k]); await act(ctx, 'look', p, { idea: i.id, words: typed(k, l?.words ?? '').trim() })(); lately.add(i.id); was.forget(); }) }, h('input', { keep: k, required: true, maxLength: 100, value: l?.words ?? '', placeholder: 'Two or three words', 'aria-label': 'What to look for on GitHub', autocomplete: 'off' }), h('button.btn', { type: 'submit', 'data-f': `lk${i.id}` }, 'Look')),
    l?.hits.length > 0 && h('ul.rows', null, l.hits.map((x) => h('li', null, h('a.row', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, h('i.sq', { class: x.state === 'open' ? 'run' : 'done' }), h('span.grow', null, h('b', null, x.title), h('small', null, `#${x.n}, ${x.kind === 'pr' ? 'pull request' : 'issue'}, ${x.state}, ${x.who}`)), icon('out'))))),
    l?.hits.length > 0 && h('label.check', null, h('input', { type: 'checkbox', checked: l.none, 'data-f': `none${i.id}`, onchange: press(async (e) => { const on = e.target.checked; if (on) lately.delete(i.id); await act(ctx, 'none', p, { idea: i.id, on })(); }) }), ` ${READ}`),
    h('small', null, h('a.plain', { href: `https://github.com/${p.repo}/discussions${l ? `?discussions_q=${encodeURIComponent(l.words)}` : ''}`, target: '_blank', rel: 'noopener noreferrer' }, 'Discussions'), ' have to be looked at there.'));
}
const PART = { bug: 'It is a bug', name: 'Short name', title: 'Title on the video', title2: 'Its second line', line: 'In one line', refs: 'Its numbers', history: 'What you know', sure: 'You tried to show that it is not so', beats: 'The scenes' };
/** What is typed for one idea, as its form has it. Pictures and the pointer are set outside of the form. */
const parts = (i) => ({ bug: i.bug, name: i.name, title: i.title[0], title2: i.title[1], line: i.line, refs: i.refs.map((r) => `#${r}`).join(', '), history: i.history, sure: i.sure, beats: i.beats.map(({ id, pill, say, secs, do: d, near }) => ({ id, pill, say, secs, do: d, near })) });
/** One idea as it is sent. A scene takes its pictures and its pointer along, wherever it stands by now. */
const whole = (i, f, move = {}) => ({ idea: i.id, ...f, beats: f.beats.map((b) => { const from = i.beats.findIndex((x) => x.id === b.id), was = i.beats[from]; return { from: was ? from : null, pill: b.pill, say: b.say, secs: Number(b.secs), do: b.do, near: b.near, x: was?.x ?? null, y: was?.y ?? null, ...(move[b.id] ?? {}) }; }) });
function edit(ctx, p, i) {
  const now = parts(i), b = boxes(`pi:${i.id}`, now), { k } = b;
  // The scenes are kept as one, at every key. One that came from elsewhere since then stands behind them, so that keeping these does not take it out.
  let beats = structuredClone(b.read('beats')), shut = () => undefined;
  if (b.was) beats.push(...now.beats.filter((x) => !b.was.beats.some((y) => y.id === x.id) && !beats.some((y) => y.id === x.id)));
  const hold = () => { b.began(); setTyped(k('beats'), structuredClone(beats)); }, again = (n) => { const z = n.ideas.find((x) => x.id === i.id); if (!z) return false; shut(); edit(ctx, n, z); };
  const keep = (n, type = 'input', o = {}) => h(type, { keep: k(n), value: now[n], autocomplete: 'off', ...o }), check = (n, text) => h('label.check', null, h('input', { type: 'checkbox', keep: k(n), checked: now[n] }), ` ${text}`);
  const list = h('div.sitebox'), said = (n) => (n === 'beats' ? `${PART[n]}: ${now.beats.map((x) => `“${x.say.replace(/\*\*/g, '') || 'no words yet'}”`).join(', ')}` : typeof now[n] === 'boolean' ? `${PART[n]}: ${now[n] ? 'yes' : 'no'}` : `${PART[n]}: ${now[n] ? `“${now[n]}”` : 'empty'}`);
  const move = (x, by) => () => {
    const n = beats.indexOf(x);
    [beats[n], beats[n + by]] = [beats[n + by], x];
    hold();
    show();
    // At the end of the list its button is off, so the keyboard goes to the other one.
    const f = (d) => list.querySelector(`[data-f="${d}${x.id}"]`), to = f(by < 0 ? 'up' : 'dn');
    (to?.disabled ? f(by < 0 ? 'dn' : 'up') : to)?.focus();
  };
  const show = () => paint(list, beats.map((x, n) => { const set = (key, v) => { x[key] = v; hold(); }; return h('fieldset.vsbox', null, h('legend', null, `Scene ${n + 1}`),
    field('What it says, nine words at most', h('input', { value: x.say, 'data-f': `say${x.id}`, maxLength: 120, placeholder: x.pill === 'Today' ? '**Click a file,** and it covers your diff.' : '**Same click,** but it opens on top.', oninput: (e) => set('say', e.target.value) }), n === 0 && 'Two stars around the first words make them white. The rest is grey.'),
    h('div.two', null, field('Label', h('select', { value: x.pill, onchange: (e) => set('pill', e.target.value) }, Object.entries(PILL).map(([v, t]) => h('option', { value: v }, t)))), field('Seconds', h('input', { type: 'number', min: 1.5, max: 8, step: 0.1, value: String(x.secs), oninput: (e) => set('secs', e.target.value) })), field('The press', h('select', { value: x.do, onchange: (e) => set('do', e.target.value) }, Object.entries(DO).map(([v, t]) => h('option', { value: v }, t)))), field('What it shows', h('select', { value: x.near ? 'near' : 'all', onchange: (e) => set('near', e.target.value === 'near') }, [['all', 'All of the picture'], ['near', 'Close to the press']].map(([v, t]) => h('option', { value: v }, t))))),
    beats.length > 1 && h('div.acts', null, btn('Move up', move(x, -1), { quiet: true, f: `up${x.id}`, disabled: n === 0 }), btn('Move down', move(x, 1), { quiet: true, f: `dn${x.id}`, disabled: n === beats.length - 1 }), btn('Take this scene out', () => { beats = beats.filter((y) => y !== x); hold(); show(); }, { quiet: true, f: `rm${x.id}` }))); }),
  beats.length < 5 && btn('Add a scene', () => { beats.push({ id: `new-${Date.now()}-${beats.length}`, pill: '', say: '', secs: 4, do: 'click', near: false }); hold(); show(); }, { icon: 'plus', f: 'addscene' }));
  show();
  return open((close) => ((shut = close), h('form.pad', { oninput: b.began, onsubmit: press(async () => {
    const was = snap(b.keys), n = latest(ctx, p), z = n.ideas.find((x) => x.id === i.id);
    // A look at GitHub or a picture that landed meanwhile is a newer version too. These words are about the same as before, so they go with it.
    const [q, at] = z && JSON.stringify(parts(z)) === JSON.stringify(now) ? [n, z] : [p, i];
    await send(ctx, 'idea', q, whole(at, { ...Object.fromEntries(Object.keys(now).map((x) => [x, b.read(x)])), beats }), again);
    sent(was, close);
  }) }, h('h2', null, 'One small thing'), differs(b, said, () => { close(); edit(ctx, p, i); }), check('bug', 'It is a bug: it worked before, or it does not do what it says'),
  field('In one line, for the post', keep('line', 'input', { required: true, maxLength: 160 })), h('div.two', null, field('Title on the video', keep('title', 'input', { maxLength: 40, placeholder: 'Open files' })), field('Its second line', keep('title2', 'input', { maxLength: 40, placeholder: 'in a dialog.' })), field('Short name', keep('name', 'input', { maxLength: 30, placeholder: 'File dialog' }))),
  list, field('Its numbers there', keep('refs', 'input', { placeholder: '#1234, #5678' }), 'The issue or discussion that asks for it. Without one, open one yourself first.'), field('What you know that saves them time', keep('history', 'textarea', { rows: 3, maxLength: 600 }), 'Version, how often, why it was taken out before, where in the code. It goes in your reply.'),
  check('sure', 'I tried to show that it is not so, from a fresh start on the newest version. It still was'),
  h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Keep it'), btn('Cancel', () => { forget(...b.keys); close(); }, { quiet: true }), btn('Take it out', press(async () => { if (await confirm('Take this idea out?', 'Its pictures go too.', 'Take it out')) { await act(ctx, 'drop', latest(ctx, p), { idea: i.id })(); forget(...b.keys); close(); } }), { quiet: true, f: 'dropidea' })))), { full: true, label: 'One small thing' });
}
/** Where a scene is by now. Somebody may have moved it on another device while a window was open here. */
function place(ctx, p, i, b) {
  const n = latest(ctx, p), z = n.ideas.find((x) => x.id === i.id), at = z ? z.beats.findIndex((x) => x.id === b.id) : -1;
  if (at < 0) throw new Error('That scene is not here any more.');
  return { n, z, at };
}
/** Sends a picture for one side of a scene. */
function pick(ctx, p, i, b, side) {
  const f = h('input', { type: 'file', accept: 'image/png,image/jpeg', onchange: press(async () => {
    const file = f.files?.[0];
    if (!file) return;
    const pic = await upright(file), { n, at } = place(ctx, p, i, b), r = await fetch(`/api/upload?${new URLSearchParams({ for: p.id, role: 'scene', idea: i.id, beat: String(at), side, rev: String(n.rev) })}`, { method: 'POST', headers: { 'content-type': pic.type }, body: pic }), j = await r.json().catch(() => ({}));
    await ctx.load('packs');
    if (!r.ok) throw new Error(j.error ?? 'The upload failed.');
  }) });
  f.click();
}
/** Where the pointer goes. The owner presses it on the picture, or moves the mark there with the arrow keys. */
function point(ctx, p, i, b) {
  let [x, y] = [b.x ?? 0.5, b.y ?? 0.5];
  const mark = h('i.tapmark'), in1 = (v) => Math.max(0, Math.min(1, v)), lay = () => { mark.style.setProperty('--x', `${x * 100}%`); mark.style.setProperty('--y', `${y * 100}%`); }, WAY = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  lay();
  open((close) => h('div.pad', null, h('h2', null, 'Press where the pointer goes'), h('button.pointpic', { type: 'button', 'data-f': 'where', 'aria-label': 'The picture before the press. The arrow keys move the mark, Enter keeps it',
    onkeydown: (e) => { const w = WAY[e.key]; if (!w) return; e.preventDefault(); [x, y] = [in1(x + w[0] * (e.shiftKey ? 0.1 : 0.01)), in1(y + w[1] * (e.shiftKey ? 0.1 : 0.01))]; lay(); },
    onclick: press(async (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      // Enter is a press without a place. Then the mark counts.
      if (e.detail && r.width && r.height) [x, y] = [in1((e.clientX - r.left) / r.width), in1((e.clientY - r.top) / r.height)];
      lay();
      const { n, z, at } = place(ctx, p, i, b);
      if (z.beats[at].shot !== b.shot) throw new Error('This picture was changed meanwhile. Open it again.');
      await act(ctx, 'idea', n, whole(z, parts(z), { [b.id]: { x, y } }))();
      close();
    }) }, h('img', { src: `/files/${b.shot}`, alt: '' }), mark), h('small', null, 'With the keyboard, move the mark with the arrow keys and press Enter.'), h('div.acts', null, btn('Another picture', () => { close(); pick(ctx, p, i, b, 'shot'); }), btn('Cancel', close, { quiet: true }))), { full: true, label: 'Where the pointer goes' });
}
const WHO = { app: 'The app', repo: 'Where it is on GitHub', who: 'Who it is for', intro: 'The first line', ask: 'The last line' };
function who(ctx, p) {
  const now = Object.fromEntries(Object.keys(WHO).map((n) => [n, p[n] ?? ''])), b = boxes(`pk:${p.id}`, now), box = (n, o) => h('input', { keep: b.k(n), value: now[n], ...o });
  open((close) => h('form.pad', { oninput: b.began, onsubmit: press(async () => { const was = snap(b.keys); await send(ctx, 'edit', p, Object.fromEntries(Object.keys(now).map((n) => [n, b.read(n).trim()])), (n) => { close(); who(ctx, n); }); sent(was, close); }) },
    h('h2', null, 'Who and what'), differs(b, (n) => `${WHO[n]}: ${now[n] ? `“${now[n]}”` : 'empty'}`, () => { close(); who(ctx, p); }), field(WHO.app, box('app', { required: true })), field(WHO.repo, box('repo', { placeholder: 'owner/name', spellcheck: false }), p.ideas.some((i) => i.looked) && 'If you change it, what was found goes, and you look again.'), field(WHO.who, box('who', { placeholder: '@founder @engineer' }), 'The one who decides and one or two who work on that part. No more.'),
    field(WHO.intro, box('intro', { required: true, maxLength: 200 })), field(WHO.ask, box('ask', { required: true, maxLength: 200 }), 'An offer, not a demand.'),
    h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Keep it'), btn('Cancel', () => { forget(...b.keys); close(); }, { quiet: true }))), { label: 'Who and what' });
}

/* ---- the video ---- */
const seen = new Map();
/** The one video that is being recorded now. Nothing else draws on its canvas until it is done. */
let taping = null;
/** The scenes as the stage wants them. Each picture lies in the same box by its own shape, and the pointer goes where it was pressed on it. `size`: how large a picture is. */
export function staged(p, size = () => BOX) {
  return ready({ app: p.app, shot: BOX, ideas: p.ideas.map((i) => ({ name: i.name || nameOf(i), title: i.title[0] ? i.title.filter(Boolean) : [nameOf(i)], ...(i.bug ? { eyebrow: 'Bug' } : {}), refs: i.refs.map((r) => `#${r}`),
    beats: i.beats.filter((b) => b.shot && b.say).map((b) => { const f = fit(BOX, size(b.shot)); return { ...(b.pill ? { pill: b.pill } : {}), say: b.say, secs: b.secs, shot: b.shot, size: size(b.shot), ...(b.near && b.x !== null ? {} : { look: 'all' }), ...(b.x === null && !b.to ? {} : { steps: [{ at: Math.min(1.8, b.secs * 0.42), do: b.x === null ? 'move' : b.do, x: f.x + (b.x ?? 0.5) * f.w, y: f.y + (b.y ?? 0.5) * f.h, ...(b.to ? { to: b.to } : {}) }] }) }; }) })) });
}
/** A canvas that plays it. The same one stays through every redraw, so nothing starts over. */
function watch(ctx, p) {
  const full = p.ideas.some((i) => i.beats.some((b) => b.shot && b.say)), had = seen.get(p.id);
  // While it is recorded it stays as it was when that began, whatever changes meanwhile.
  if (had && had === taping) return had;
  if (!full) return { el: null };
  if (had?.rev === p.rev) return had;
  const el = had?.el ?? h('canvas.stagepic', { width: W, height: H, role: 'img', 'aria-label': `The video for ${p.app}` }), img = had?.img ?? new Map(), v = { rev: p.rev, el, img, line: had?.line ?? h('small'), secs: 0, play: () => undefined, pack: null };
  seen.set(p.id, v);
  const g = el.getContext('2d'), names = [...new Set(p.ideas.flatMap((i) => i.beats.flatMap((b) => [b.shot, b.to])).filter(Boolean))];
  void Promise.all([letters(p.ideas), ...names.filter((n) => !img.has(n)).map((n) => new Promise((ok) => { const x = new Image(); x.onload = () => { img.set(n, x); ok(); }; x.onerror = ok; x.src = `/files/${n}`; }))]).then(() => {
    if (!names.some((n) => img.has(n)) || seen.get(p.id) !== v) return;
    v.pack = staged(p, (n) => { const x = img.get(n); return x ? [x.naturalWidth, x.naturalHeight] : BOX; });
    const tl = timeline(v.pack), show = (t) => draw(g, v.pack, t, (n) => img.get(n), tl);
    v.secs = tl.secs;
    v.show = show;
    let run = 0;
    v.play = () => { const from = performance.now(), me = ++run, step = () => { const t = (performance.now() - from) / 1000; if (me !== run || !el.isConnected) return; show(Math.min(t, tl.secs)); if (t < tl.secs) requestAnimationFrame(step); else show(tl.parts[1]?.at + 1); }; step(); };
    v.stop = () => { run++; };
    show((tl.parts[1]?.at ?? 0) + 1);
    ctx.render();
  });
  return v;
}
/** The video with its buttons. `shut`: it can be played, and not saved yet. */
function film(ctx, p, shut) {
  const v = watch(ctx, p), on = !!v.el && taping === v;
  return v.el && [v.el, h('div.acts', null, btn('Play', () => v.play(), { f: `play${p.id}`, icon: 'play', disabled: on }), btn('Save the video', press(() => save(ctx, p, v)), { f: `save${p.id}`, icon: 'down', disabled: shut || !!taping }), on ? v.line : h('small', null, `${v.secs.toFixed(1)} seconds, no sound`))];
}
/** X takes H.264 in MP4. */
const TYPES = ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1.4D0028'];
/** Records it in real time, without a sound track, and hands it to the owner. */
async function save(ctx, p, v) {
  const type = TYPES.find((x) => window.MediaRecorder?.isTypeSupported(x));
  if (taping) throw new Error('One video is being recorded already.');
  if (!type) throw new Error('This browser cannot save MP4. Use Chrome or Edge on a computer.');
  if (!v.show) throw new Error('The pictures are still loading.');
  const secs = v.secs, parts = [], say = (t) => { v.line.textContent = `Recording, ${Math.floor(t)} of ${Math.ceil(secs)} s. Keep this tab in front.`; };
  v.stop();
  taping = v;
  say(0);
  ctx.render();
  toast(`It records in real time. Keep this tab in front for ${Math.ceil(secs)} seconds.`);
  let iv = 0, gone = () => undefined;
  try {
    const rec = new MediaRecorder(v.el.captureStream(FPS), { mimeType: type, videoBitsPerSecond: 12_000_000 });
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    const done = new Promise((ok) => { rec.onstop = ok; });
    v.show(0);
    rec.start(1000);
    const from = performance.now();
    await new Promise((ok, no) => {
      // A tab in the back draws about once a second. That would be a row of still pictures.
      gone = () => document.hidden && no(new Error('The video did not record through. Keep this tab in front, and try again.'));
      document.addEventListener('visibilitychange', gone);
      rec.onerror = () => no(new Error('The recording failed. Try again.'));
      iv = setInterval(() => { const t = (performance.now() - from) / 1000; gone(); v.show(Math.min(t, secs)); say(Math.min(t, secs)); if (t >= secs) ok(); }, 1000 / FPS);
      gone();
    }).finally(() => { if (rec.state !== 'inactive') rec.stop(); });
    await done;
  } finally {
    clearInterval(iv);
    document.removeEventListener('visibilitychange', gone);
    taping = null;
    ctx.render();
  }
  const a = h('a', { href: URL.createObjectURL(new Blob(parts, { type: 'video/mp4' })), download: `feedback-${p.app.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.mp4` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  toast('Saved. Look at it once on your phone, without sound.');
}

/* ---- once it is out ---- */
/** Also for a link that was the wrong one. */
function posted(ctx, p) {
  const k = `pk:${p.id}:url`, was_ = p.posted_url ?? '';
  open((close) => h('form.pad', { onsubmit: press(async () => { const was = snap([k]); await send(ctx, 'out', p, { url: typed(k, was_).trim() }, (n) => { close(); posted(ctx, n); }); sent(was, close); }) }, h('h2', null, 'Where is it?'), field('The link of your post', h('input', { keep: k, value: was_, required: true, placeholder: 'https://x.com/…', autocomplete: 'off' }), !out(p) && 'Your first reply stands on the next page, to copy. Put it under the post right away. Then stay for an hour: a quick answer to a question is worth more than the post.'), h('div.acts', null, h('button.btn.main', { type: 'submit' }, out(p) ? 'Keep it' : 'It is out'), btn('Cancel', () => { forget(k); close(); }, { quiet: true }))), { label: 'Where is it?' });
}
/** Which of those that are out are unfolded. A new one is: its reply is wanted now. */
const wide = new Map();
function gone(ctx, p) {
  const on = wide.get(p.id) ?? Date.now() - p.posted_at < 86_400_000, shut = p.unsafe.length > 0;
  return h('li.said', { 'data-row': `pk:${p.id}` }, h('i.sq.done'), h('div.grow', null, h('b', null, p.app), h('small', null, `Posted ${ago(p.posted_at)}`), p.ideas.map((i) => h('div.camerow', null, h('span.grow', null, nameOf(i)), h('select', { 'data-f': `came${i.id}`, 'aria-label': `What came of ${nameOf(i)}`, value: i.came, onchange: press(async (e) => act(ctx, 'came', p, { idea: i.id, came: e.target.value })()) }, Object.entries(CAME).map(([v, t]) => h('option', { value: v }, t))))),
    on && h('div.outbox', null, words(p, shut), shut && h('ul.plainlist', null, p.unsafe.map((x) => h('li', null, x))), film(ctx, p, shut)),
    h('div.acts', null, h('a.btn', { href: p.posted_url, target: '_blank', rel: 'noopener noreferrer' }, 'Open the post', icon('out')), btn(on ? 'Fold it up' : 'Its words and video', () => { wide.set(p.id, !on); ctx.render(); }, { quiet: true, f: `wide${p.id}` }), btn('Change the link', () => posted(ctx, p), { quiet: true, f: `url${p.id}` }), bin(ctx, p, 'Its words and pictures go here, and what came of it is not counted any more. Your post stays where it is.'))));
}
