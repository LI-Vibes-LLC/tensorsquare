// Five minutes a day: one question at a time, spoken or typed, and what each answer becomes.
import { api, btn, confirm, forget, h, icon, press, setTyped, toast, typed, typedLike, word } from './ui.js';
import { teaser } from './brief.js';
import { show } from './loop.js';
import { save } from './share.js';
import { recorder, upload } from './story.js';

/** A recording belongs to the question it was started on, whatever is on the screen when it ends. `held`: ones the server does not have yet, by question. */
let rec = null;
const held = new Map(), writing = new Set(), sending = new Set();
/** Questions with something said or typed here. They stay on the list after midnight, until they are sent or skipped. */
export const query = () => { const ids = new Set([...held.keys(), ...typedLike('f:').filter((k) => typed(k)).map((k) => k.split(':')[1])]); return ids.size ? `keep=${[...ids].map(encodeURIComponent).join(',')}` : ''; };
addEventListener('unpaired', () => { void rec?.stop(); rec = null; held.clear(); });
addEventListener('beforeunload', (e) => { if (rec || held.size) e.preventDefault(); });
const send1 = async (ctx, q, blob) => {
  const k = `f:${q.id}`;
  held.set(q.id, { q, blob });
  const audio = (await upload(q.id, 'voice', blob)).file;
  setTyped(`${k}:a`, audio);
  held.delete(q.id);
  if (!ctx.S.data.settings?.transcribes) return ctx.render();
  writing.add(q.id);
  ctx.render();
  // Words from the recording, if this machine can make them. Otherwise the owner types or dictates.
  await api('five/words', { audio }).then((x) => setTyped(k, [typed(k, ''), x.text].filter(Boolean).join(' ')), () => undefined);
  writing.delete(q.id);
  ctx.render();
};
const finish = async (ctx) => {
  const r = rec;
  if (!r) return;
  rec = null;
  ctx.render();
  const blob = await r.stop();
  if (!blob.size) throw new Error('Nothing was recorded. Check your microphone and try again.');
  try { await send1(ctx, r.q, blob); } finally { ctx.render(); }
};
const file = (x) => save(x.blob, `my-answer.${x.blob.type.includes('mp4') ? 'm4a' : x.blob.type.includes('ogg') ? 'ogg' : 'webm'}`);
const WHY = { question: 'An agent is waiting', surprise: 'A surprise', promise: 'A promise', conflict: 'Two answers on record', story: 'A story', heard: 'Someone asked', agent: 'An agent wonders' };

export function page(ctx) {
  const f = ctx.S.data.five;
  if (!f) return h('p.muted', null, 'Loading');
  const at = f.questions.findIndex((q) => q.state === 'open'), q = f.questions[at];
  // Answered or skipped on another device while the owner spoke. Their words are still theirs.
  const lost = [...held.values()].filter((x) => x.q.id !== q?.id);
  return h('div.five-page', null, h('header', null, h('button.icon', { 'aria-label': 'Back to the Square', onclick: () => ctx.go('make') }, icon('back')), h('div.dots', { role: 'img', 'aria-label': `Question ${at + 1} of ${f.questions.length}` }, f.questions.map((x, i) => h('i', { class: x.state === 'open' ? (i === at ? 'now' : '') : 'done' })))),
    teaser(ctx, () => show(ctx, 'brief')),
    lost.map((x) => h('div.note', null, h('span.grow', null, `Your recording about “${x.q.text}” was not saved.`), btn('Save it to this computer', () => file(x), { f: `ld${x.q.id}` }), btn('Throw it away', () => { held.delete(x.q.id); ctx.render(); }, { quiet: true, f: `lt${x.q.id}` }))),
    !f.questions.length ? h('div.empty', null, h('h1', null, 'Nothing to ask today.'), h('p', null, 'Questions come from what your agents finished, what people asked, and guesses that were far off.'), btn('Back to the Square', () => ctx.go('make'), { main: true })) : q ? ask(ctx, q, at, f.questions.length) : done(ctx, f));
}
function ask(ctx, q, i, n) {
  const k = `f:${q.id}`, bars = h('div.wave.big', { 'aria-hidden': 'true' }, Array.from({ length: 56 }, () => h('i'))), waiting = !!q.waits, audio = typed(`${k}:a`, null) ?? q.recording, off = sending.has(q.id);
  const on = rec?.q.id === q.id, mine = held.get(q.id), all = [k, `${k}:a`, `${k}:t`, `${k}:d`, `${k}:l`, `${k}:lt`], wait = () => !typed(k, '').trim() || writing.has(q.id) || sending.has(q.id);
  const record = press(async () => {
    if (rec) return finish(ctx);
    let away = 0;
    const stop = await recorder((l) => {
      const b = document.querySelector('.wave.big'), f = b?.firstChild;
      if (f && b.offsetParent) { away = 0; b.append(f); f.style.setProperty('height', `${6 + Math.min(1, l * 2.2) * 94}%`); }
      // The owner went somewhere else, or the question was answered on another device. The microphone does not stay on behind their back; what they said is kept.
      else if (rec?.stop === stop && ++away > 8) void finish(ctx).catch((e) => toast(e.message, true));
    });
    if (rec || !document.querySelector('.asked')) return void stop();
    rec = { q, stop };
    ctx.render();
  });
  const send = press(async () => {
    // What is sent is what stands there. Until it has arrived, nothing can be typed that would be lost.
    sending.add(q.id);
    for (const x of document.querySelectorAll('.asked textarea, .asked input')) x.type === 'checkbox' ? (x.disabled = true) : (x.readOnly = true);
    try { await send2(); } finally { sending.delete(q.id); ctx.render(); }
  });
  const send2 = async () => {
    await api('five/answer', { id: q.id, text: typed(k), audio: audio ?? undefined, tell: typed(`${k}:t`, true), draft: !q.closed && typed(`${k}:d`, !waiting), lesson: typed(`${k}:l`, false) ? typed(`${k}:lt`, '') || typed(k) : '' });
    forget(...all);
    await ctx.load('five', 'make', 'share');
  };
  return h('div.asked', null, h('small.eyebrow', null, `${word(i + 1)} of ${word(n).toLowerCase()}. ${WHY[q.kind] ?? ''}`), h('h1', null, q.text), h('p.muted', null, q.why),
    waiting && h('div.acts', null, (ctx.S.data.make?.questions.find((x) => `question:${x.id}` === q.ref)?.asked[0].options ?? []).map((o) => btn(o.label, () => { setTyped(k, o.label); ctx.render(); }, { disabled: off }))),
    on ? bars : null,
    h('div.speak', null, ctx.S.data.settings?.transcribes && h('button.micbtn', { 'aria-label': on ? 'Stop recording' : 'Answer out loud', class: on ? 'on' : '', disabled: off, onclick: record, 'data-f': 'mic' }, icon(on ? 'stop' : 'mic')), h('textarea', { keep: k, rows: 4, readOnly: off, placeholder: writing.has(q.id) ? 'Writing down what you said' : 'Type it, or say it with the microphone on your phone’s keyboard.', 'aria-label': 'Your answer', oninput: () => { const b = document.querySelector('.asked .main'); if (b && !on) b.disabled = wait(); }, onkeydown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing && e.keyCode !== 229 && !on && !wait()) void send(e); } })),
    mine ? h('div.note', null, h('span.grow', null, 'Your recording is not saved yet.'), btn('Save it', press(() => send1(ctx, q, mine.blob)), { main: true, f: 'sv' }), btn('Save it to this computer', () => file(mine)), btn('Throw it away', () => { held.delete(q.id); ctx.render(); }, { quiet: true }))
      : writing.has(q.id) ? h('p.note', null, 'Writing down what you said.') : audio && h('div.note', null, h('span.grow', null, typed(k, '').trim() ? 'Your recording is kept with this answer.' : 'Your recording is kept. Its words are not written down here, so type your answer too.'), h('a.btn', { href: `/files/${audio}?download`, download: '' }, 'Save it to this computer'), btn('Throw it away', press(async () => { if (!(await confirm('Throw your recording away?', 'It is gone for good. What you typed stays.', 'Throw it away'))) return; await api('five/unrecord', { id: q.id }); forget(`${k}:a`); await ctx.load('five'); }), { quiet: true, disabled: off, f: `un${q.id}` })),
    h('div.becomes', null, h('b', null, 'Your answer becomes'), waiting && check(`${k}:t`, true, 'The answer that agent is waiting for'), q.closed ? h('small.muted', null, `Not a post. ${q.closed}`) : check(`${k}:d`, !waiting, 'The start of a post, in your words'), check(`${k}:l`, false, 'A lesson every agent gets', ctx), typed(`${k}:l`, false) && h('input', { keep: `${k}:lt`, placeholder: 'The lesson in one sentence', 'aria-label': 'The lesson in one sentence' })),
    // While the owner speaks there is one thing to press. What becomes of the words is chosen after.
    h('div.acts', null, on ? btn('Done talking', record, { main: true, icon: 'stop' })
      : [btn(off ? 'Sending' : i + 1 === n ? 'Done' : 'Next question', send, { main: true, disabled: wait() }), btn('Skip', press(async () => {
        if ((typed(k, '').trim() || mine || audio) && !(await confirm('Skip this one?', 'What you said or typed here goes with it.', 'Skip it'))) return;
        await api('five/skip', { id: q.id });
        held.delete(q.id);
        forget(...all);
        await ctx.load('five');
      }), { quiet: true, disabled: off })]));
}
const check = (k, on, label, ctx) => h('label.tick', null, h('input', { type: 'checkbox', keep: k, checked: typed(k, on), onchange: () => ctx?.render() }), label);
function done(ctx, f) {
  const said = f.questions.filter((q) => q.state === 'answered');
  return h('div.asked', null, h('small.eyebrow', null, 'Today'), h('h1', null, said.length ? 'That is all. Your agents have the rest.' : 'All skipped. See you tomorrow.'),
    h('ul.became', null, said.map((q) => h('li', null, h('b', null, q.text), h('q', null, q.answer), h('ul', null, (q.became ?? []).map((b) => h('li', { class: b.ok === null ? 'wait' : b.ok ? 'ok' : 'no' }, icon(b.ok === null ? 'clock' : b.ok ? 'check' : 'close'), b.what)))))), h('div.acts', null, btn('Back to the Square', () => ctx.go('make'), { main: true }), btn('See the drafts', () => ctx.go('share'))));
}
