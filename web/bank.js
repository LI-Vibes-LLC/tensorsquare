// TensorBank: one question, one answer, where it came from, and what it replaced.
import { kindOf, rulesIn, settleAll, titleOf, valueAfter, valueOf } from './rules.js';
import { ago, api, aside, btn, chip, confirm, day, field, forget, h, icon, onHeld, open, paint, plural, press, setAside, setTyped, snap, start, toast, typed } from './ui.js';

export const LEVEL = { settled: 'Settled', said: 'You said it', seen: 'Seen in a result', agent: 'An agent said it', outside: 'From outside' };
const KIND = { decision: 'Decision', rule: 'Rule', promise: 'Promise', lesson: 'Lesson' };
const STATE = { current: ['In force', 'ok'], reported: ['Not settled', 'need'], conflicting: ['Two answers', 'need'], unknown: ['Not known', ''] };
const STEP = 30, MORE = 200;
/** A due date is a calendar day where the owner is: shown, filled in and saved in this browser's time zone, never in UTC. */
export const ymd = (t) => { const d = new Date(t); return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const dueAt = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d, 17).getTime(); };
/** What is settled here holds in every project. */
const EVERY = 'everywhere', ME = 'only-me';
const WHO = { [EVERY]: 'Every agent of yours reads it, in every project', [ME]: 'No agent and no draft ever reads it' };
let answer = null, asking = false, asked = 0, only = '', part = 'facts', limit = STEP;

/** What the `bank` read asks for. The server counts and pages, so the screen never cuts a list short without saying so. */
export const query = () => `part=${part}&limit=${limit}${only ? `&project=${encodeURIComponent(only)}` : ''}`;
function choose(ctx, o) {
  if (o.only !== undefined) only = o.only;
  if (o.part !== undefined) part = o.part;
  limit = STEP;
  ctx.render();
  void ctx.load('bank');
}

export async function ask(ctx) {
  const q = typed('ask', '').trim();
  if (!q) return;
  // Only the last question counts. A slow answer to the one before does not take its place.
  const n = ++asked;
  asking = true;
  ctx.render();
  try {
    const a = await api('bank/ask', { q, project: only || undefined });
    if (n === asked) answer = { q, a };
  } catch (e) {
    if (n === asked) toast(e.message, true);
  }
  if (n !== asked) return;
  asking = false;
  ctx.render();
}
const name = (ctx, key) => ctx.S.data.bank?.projects.find((p) => p.key === key)?.name ?? key;
const timeline = (ctx, history) => history.length > 0 && h('ol.time', null, [...history].reverse().slice(0, 6).map((v) => h('li', { class: v.status === 'current' ? 'now' : '' }, h('small', null, `${day(v.from)}${v.to ? ` to ${day(v.to)}` : ''}`), h('span', null, v.statement, v.quote && v.quote !== v.statement && h('q', null, v.quote), v.evidenceId && h('button.plain', { onclick: () => openItem(ctx, v.evidenceId) }, h('small', null, 'Where it was said'))), chip(v.status === 'replaced' ? 'Replaced' : LEVEL[v.level] ?? v.level, v.status === 'current' ? 'ok' : ''))));
/** Near subjects for a question with no answer. The owner's pick is kept for that one decision, so the same question works next time. */
const near = (ctx, q, a, show) => a.close?.length > 0 && h('div', null, h('p.muted', null, 'Not an answer, only what comes near. If you meant one of these, pick it, and this question works next time.'),
  h('ul.facts-list', null, a.close.map((c) => h('li', null, h('div.grow', null, h('small.eyebrow', null, `${name(ctx, c.project)}, since ${day(c.from)}`), h('b', null, c.subject)), btn('I meant this', press(async () => { const r = await api('bank/learn', { q, id: c.id, head: c.head }); show(r, true); await ctx.load('bank'); }, 'Kept for next time. You can undo it under What changed.'), { f: `n${c.id}` })))));
export function answerCard(ctx, a, closing, q, show) {
  const [label, kind] = STATE[a.state];
  return h('article.answer', { class: a.state, tabindex: '-1' }, h('header', null, chip(label, kind), a.project && h('small', null, `${name(ctx, a.project)}${a.when ? `, ${day(a.when)}` : ''}`)), h('p.sentence', null, a.sentence),
    timeline(ctx, a.history), show && near(ctx, q, a, show),
    h('div.acts', null, a.state === 'reported' && a.fact ? btn('Settle it', () => { closing?.(); settle(ctx, a.fact); }, { main: true }) : a.state === 'unknown' ? btn('Settle something about this', () => { closing?.(); settle(ctx, {}); }) : a.fact ? btn('Change it', () => { closing?.(); settle(ctx, { ...a.fact, replacing: true }); }) : null, a.state === 'unknown' && q && (ctx.S.data.make?.memory ?? []).some((m) => m.on) && btn('Let an agent look', () => { closing?.(); void letLook(ctx, q); }, { quiet: true }), a.fact && btn('Who was told', () => told(a.fact), { quiet: true })));
}
/** Rules find words, a model finds what was meant. An agent that has the memory looks for it in several wordings. It costs a run of a plan, so the owner starts it. */
async function letLook(ctx, q) {
  const { startDialog } = await import('./make.js'), ps = ctx.S.data.make.projects ?? [], p = ps.find((x) => x.key === only) ?? ps[0];
  if (p) setTyped('st:where', `${p.machine}/${p.id}`);
  // An agent reads the memory of the project it works in, and of no other.
  if (!only && ps.length > 1) toast('Choose under “Where” whose memory it should read');
  startDialog(ctx, `Find out from TensorBank: ${q}\n\nSearch with memory_search in at least four different wordings, and read what looks close with memory_get. Do not look anywhere else and change nothing. Answer in two sentences, then quote the exact words it rests on, who said them and when. If it is not there, say so, and name what came nearest.`);
}
export function page(ctx) {
  const b = ctx.S.data.bank;
  if (!b) return h('p.muted', null, ctx.S.fail?.bank ?? 'Loading');
  // A reply for another part or project is not shown as this one while the right one is on its way.
  const fresh = b.part === part && (b.project ?? '') === only, n = (k) => (fresh && b.totals ? ` (${b.totals[k].toLocaleString('en-US')})` : '');
  return h('div.bank-page', null,
    h('div.askbox', null, h('h1', null, 'What do you want to know?'), h('form', { onsubmit: (e) => { e.preventDefault(); void ask(ctx); } }, h('input', { keep: 'ask', placeholder: 'What is the launch price? What did I promise? What was it in October?', 'aria-label': 'Ask TensorBank', autocomplete: 'off' }), h('button.btn.main', { type: 'submit', 'aria-busy': String(asking) }, 'Ask')),
      answer ? answerCard(ctx, answer.a, undefined, answer.q, (a, to) => { answer = { q: answer.q, a }; ctx.render(); if (to) document.querySelector('.askbox .answer')?.focus(); }) : null),
    b.reached?.tasks > 0 && h('p.muted.reached', null, `${plural(b.reached.tasks, 'task')} of your agents started this week with what you settled here.`),
    h('div.filters', null, h('button', { 'aria-pressed': String(!only), onclick: () => choose(ctx, { only: '' }) }, 'Everything'), b.projects.map((p) => h('button', { 'aria-pressed': String(only === p.key), onclick: () => choose(ctx, { only: p.key }) }, p.name)), h('span.grow'), btn('Settle something', () => settle(ctx, only ? { project: only } : {}), { icon: 'plus' })),
    h('div.split', null,
      h('section', null, h('nav.seg', null, [['facts', 'Settled'], ['open', 'Not settled'], ['old', 'Replaced']].map(([k, label]) => h('button', { 'aria-pressed': String(part === k), onclick: () => choose(ctx, { part: k }) }, `${label}${n(k)}`))),
        fresh ? list(ctx, b) : h('p.muted', null, 'Loading')),
      h('aside', null, h('h3', null, 'Projects'), h('p.muted', null, 'A project reads only its own memory, unless you link it. Drafts come only from the ones you share.'), b.projects.map((p) => project(ctx, p, b)),
        (b.missing ?? []).length > 0 && [h('h3', null, 'Asked, and not known'), h('p.muted', null, 'Your agents looked these up and TensorBank had no answer.'), h('ul.changes', null, b.missing.map((g) => h('li', null, h('span.grow', { title: g.also.join('\n') }, g.text, h('small', null, `${name(ctx, g.project)}. ${plural(g.tasks, 'task')}${g.also.length ? `, asked ${g.also.length + 1} ways` : ''}, ${ago(g.last)}`)),
          g.near.length ? btn('Look', () => { choose(ctx, { only: g.project }); setTyped('ask', g.text); }, { quiet: true, f: `gl${g.id}` }) : btn('Settle it', () => settle(ctx, { project: g.project }), { quiet: true, f: `gs${g.id}` }), btn('Let it go', press(async () => { await api('bank/unmiss', { ids: g.ids }); await ctx.load('bank'); }), { quiet: true, f: `gx${g.id}` }))))],
        b.notes > 0 && h('div.acts', null, btn(`${plural(b.notes, 'note')} your agents wrote in two weeks`, () => notes(ctx), { quiet: true, f: 'notes' })),
        b.changes.length > 0 && h('h3', null, 'What changed'), h('ul.changes', null, b.changes.slice(0, 12).map((c) => h('li', null, h('span.grow', null, named(b.projects, c.summary), h('small', null, ago(c.at))), c.undone ? h('small', null, 'Undone') : c.canUndo && btn('Undo', press(async () => { await api('bank/undo', { id: c.id }); await ctx.load('bank', 'learn'); }, 'Put back'), { quiet: true, f: c.id })))),
        b.unread > 0 && h('p.note', null, `Still reading in ${plural(b.unread, 'finished task')}. It goes by itself, a few at a time.`),
        h('small.muted', null, `${plural(b.evidence, 'thing')} kept word for word. Keys and passwords are taken out before anything is saved.`), b.totals?.facts > 0 && h('div.acts', null, h('a.btn.quiet', { href: '/memory.md', download: '' }, icon('down'), 'All that is settled, as a text file')))));
}
/** Rules that many projects write down for their agents, for a TensorBank that is nearly empty. Nothing is settled until the owner says yes to it. */
const STARTERS = [['Only what was asked', 'Do what was asked and nothing else. No other changes on the side.'], ['Bug fixes', 'Every bug fix comes with a test that failed before it.'], ['Before you are done', 'Run the tests before you say you are done, and say what you ran.'], ['Pushing', 'Ask before you push, open a pull request or delete anything.'], ['Packages', 'Do not add a package without asking.'], ['Generated files', 'Never change a file that is generated. Change what it is made from.']];
function starters(ctx, b) {
  if (part !== 'facts' || (b.totals?.facts ?? 0) >= 4 || (only && only !== EVERY)) return null;
  const have = new Set(b.facts.map((f) => f.subject)), left = STARTERS.filter(([s]) => !have.has(s));
  return left.length > 0 && h('section.starters', null, h('h3', null, 'Start with a rule or two'), h('p.muted', null, 'Every agent of yours keeps to them, in every project. You can change or retire each one.'), h('ul.facts-list', null, left.map(([subject, statement]) => h('li', null, h('div.grow', null, h('b', null, statement)), h('div.acts', null, btn('Yes', press(async () => { await api('bank/settle', { project: EVERY, kind: 'rule', subject, statement, standing: null }); await ctx.load('bank', 'learn'); }), { f: `start${subject}` }))))), h('div.acts', null, btn('Paste rules you already have', () => pasteRules(ctx), { quiet: true, f: 'pasterules' })));
}
/** A CLAUDE.md, an AGENTS.md or a plain list: the owner ticks what counts, and every agent of every maker has it. Nothing is settled that was not ticked. */
function pasteRules(ctx) {
  const have = new Set((ctx.S.data.bank?.facts ?? []).map((f) => f.statement.toLowerCase())), ps = ctx.S.data.bank?.projects ?? [], off = new Set();
  let from = '', found = [];
  open((close) => {
    // The box one types in stays as it is. What was found is drawn below it, on its own.
    const below = h('div'), ticked = () => found.filter((r) => !off.has(r.statement));
    const draw = () => paint(below,
      from.trim() && !found.length && h('p.muted', null, 'No rule found in it. One in each line works best.'),
      found.length > 0 && [h('div.found', null, found.map((r) => h('label.tick', null, h('input', { type: 'checkbox', checked: !off.has(r.statement), onchange: (e) => { if (e.currentTarget.checked) off.delete(r.statement); else off.add(r.statement); draw(); } }), r.statement))),
        field('They hold in', h('select', { keep: 'pr:where', value: EVERY }, [{ key: EVERY, name: 'Every project' }, ...ps.filter((p) => p.key !== EVERY && p.key !== 'general')].map((p) => h('option', { value: p.key }, p.name))))],
      h('div.acts', null, found.length > 0 && btn(ticked().length ? `Settle ${plural(ticked().length, 'rule')}` : 'Tick one first', press(async () => {
        const l = ticked(), project = typed('pr:where', EVERY), was = snap(['pr:text', 'pr:where']);
        if (!l.length) throw new Error('Tick at least one.');
        const n = await settleAll(l, (subject, statement) => api('bank/settle', { project, kind: 'rule', subject, statement, standing: null }));
        for (const r of l) have.add(r.statement.toLowerCase());
        // Pasted more meanwhile: it stays open, with what is not settled yet.
        if (was.forget()) close(); else read(typed('pr:text', ''));
        await ctx.load('bank', 'learn');
        toast(`${plural(n, 'rule')} settled${n < l.length ? `, ${l.length - n} were there already` : ''}`);
      }), { main: true }), btn('Close', close, { quiet: true })));
    const read = (v) => { from = v; found = rulesIn(from).filter((r) => !have.has(r.statement.toLowerCase())); off.clear(); if (found.length > 15) for (const r of found) off.add(r.statement); draw(); };
    const body = h('div.pad', null, h('h2', null, 'Paste rules you already have'), h('p.muted', null, 'From a CLAUDE.md, an AGENTS.md or your own list. Untick what should not count.'), h('textarea', { keep: 'pr:text', rows: 6, 'aria-label': 'Your rules', oninput: (e) => read(e.target.value) }), below);
    onHeld(below, draw);
    read(typed('pr:text', ''));
    return body;
  }, { label: 'Paste rules' });
}
function list(ctx, b) {
  const facts = b.facts;
  if (!facts.length) return starters(ctx, b) || h('div.empty', null, h('b', null, part === 'facts' ? 'Nothing settled yet' : part === 'open' ? 'Nothing waiting' : 'Nothing replaced'), h('p', null, part === 'open' ? 'When an agent notes something, it waits here until you settle it. Agents see it marked as not settled.' : 'Settle a decision once, and every agent in that project gets it, with any exception.'));
  const left = b.total - facts.length;
  return [h('ul.facts-list', null, facts.map((f) => h('li', null, h('div.grow', null, h('small.eyebrow', null, `${KIND[f.kind]}${only ? '' : ` in ${name(ctx, f.project)}`}`), h('b', null, f.statement), about(f), b.reached?.by[f.id] > 0 && h('small.block', null, `Reached ${plural(b.reached.by[f.id], 'task')} lately`)), acts(ctx, f)))),
    left > 0 && h('div.acts.more', null, h('small.muted.grow', null, `Showing the newest ${facts.length.toLocaleString('en-US')} of ${b.total.toLocaleString('en-US')}.`), btn(left > MORE ? `Show ${MORE.toLocaleString('en-US')} more` : `Show the last ${left.toLocaleString('en-US')}`, press(async () => { limit = facts.length + MORE; await ctx.load('bank'); }), { f: 'more' })), starters(ctx, b)];
}
/** What a decision rests on: the words the owner typed, where they are known. */
const rests = (f) => (f.yours && !f.quote ? { evidenceId: f.yours.evidence, quote: f.yours.text } : { evidenceId: f.evidenceId ?? undefined, quote: f.evidenceId ? f.quote ?? undefined : undefined });
const about = (f) => [f.yours && h('p.yours', null, 'You wrote: ', `“${f.yours.text.length > 260 ? `${f.yours.text.slice(0, 260)}…` : f.yours.text}”`), f.exception != null && f.exception !== '' && h('p.exc', null, `Except: ${f.exception}`), f.because && h('p.muted', null, `Because: ${f.because}`), h('small', null, `${f.level === 'settled' ? 'Settled' : `${LEVEL[f.level]} (${f.by})`} ${day(f.from)}${f.due != null ? `. Due ${day(f.due)}` : ''}${f.previous ? `. Before: ${f.previous.value ?? f.previous.statement}` : ''}`)];
/** What can be done to one fact. `done` closes the dialog it sits in, if any. */
function acts(ctx, f, done) {
  const then = (fn) => () => { done?.(); fn(); };
  return h('div.acts', null, f.status === 'suggested' ? [plain(f) && btn('Yes', press(async () => { if (await yes(ctx, f)) done?.(); }), { f: `y${f.id}`, main: true }), btn(plain(f) ? 'Change it' : 'Settle it', then(() => settle(ctx, f)), { f: `s${f.id}`, main: !plain(f) }), btn('Forget', forgetIt(ctx, f, done), { quiet: true, f: `x${f.id}` })]
    : f.status === 'current' ? [btn('Change', then(() => settle(ctx, { ...f, replacing: true })), { f: `c${f.id}` }), btn('Who was told', () => told(f), { quiet: true, f: `t${f.id}` }), f.previous && f.project !== ME && Date.now() - f.from < 14 * 86_400_000 && ctx.S.data.make?.machines?.length > 0 && btn('Find the old one', then(() => findOld(ctx, f)), { quiet: true, f: `o${f.id}` }), btn('Retire', press(async () => { await api('bank/retire', { id: f.id, why: 'No longer true' }); done?.(); await ctx.load('bank', 'learn'); }, 'Retired. You can undo it.'), { quiet: true, f: `r${f.id}` })]
    : btn('Forget', forgetIt(ctx, f, done), { quiet: true, f: `x${f.id}` }));
}
/** What was decided is changed here in a second. What was made from the old one is not: pages, tests, guides, other places in the code. An agent looks, and changes nothing before the owner says so. */
async function findOld(ctx, f) {
  const { startDialog } = await import('./make.js'), was = f.previous.value ?? f.previous.statement, now = f.value ?? f.statement, p = (ctx.S.data.make.projects ?? []).find((x) => x.key === f.project);
  if (p) setTyped('st:where', `${p.machine}/${p.id}`);
  startDialog(ctx, `“${f.subject}” changed.\nBefore: ${was}\nNow: ${now}${f.exception ? `\nExcept: ${f.exception}` : ''}\n\nLook through this project for everything that still says the old one: code, tests, pages, guides, texts for customers. List each place with its file and line, and what you would write there. Change nothing before I said yes. What is old on purpose, like a history or the exception, stays: say so.`);
}
/** What agents wrote into the memory without being asked. Not settled, but found by the next one that looks. The owner reads it here and can take each out. */
async function notes(ctx) {
  const r = await api('notes').catch((e) => { toast(e.message, true); return null; });
  if (!r) return;
  open((close) => {
    const body = h('div.pad'), draw = () => paint(body, h('h2', null, 'What your agents wrote down'), h('p.muted', null, 'Nobody settled these. Another agent that looks can find them, marked as an agent’s word.'),
      r.notes.length ? h('ul.rows', null, r.notes.map((n) => h('li.said', null, h('span.grow', null, h('b', null, n.text), h('small', null, `${n.author}${n.role === 'outside' ? ', from outside' : ''}, in ${name(ctx, n.project)}, ${ago(n.at)}`)), btn('Forget', press(async () => { if (await forgetFlow(ctx, { evidence: n.id }, { title: 'Forget this note?', lead: 'It goes from TensorBank and stays out.', tail: '', yes: 'Forget it' })) { r.notes = r.notes.filter((x) => x !== n); draw(); } }), { quiet: true, f: `n${n.id}` })))) : h('p.muted', null, 'Nothing left.'), h('div.acts', null, btn('Close', close, { main: true })));
    draw();
    return body;
  }, { label: 'Notes of agents' });
}
/** A suggestion that replaces nothing and has no date can be settled as it stands. Not a rule that an agent thought of: every agent would keep to it, so the owner opens it first. */
const plain = (f) => !f.standing && f.due == null && f.kind !== 'promise' && f.level !== 'outside' && !(f.kind === 'rule' && f.level !== 'said');
/** One press, for words the owner has just read. With other ways to ask, which an agent may have written, the form shows them first. Undo stands under "What changed". */
async function yes(ctx, f) {
  const l = await api(`asks?fact=${encodeURIComponent(f.id)}`);
  if (l.asks.length) return void settle(ctx, f);
  try {
    await api('bank/settle', { project: f.project, kind: f.kind, subject: f.subject, statement: f.statement, value: f.value ?? undefined, exception: f.exception ?? undefined, because: f.because ?? undefined, replaces: f.id, standing: null, ...rests(f), asks: [], asksRev: l.rev });
  } catch (e) {
    if (e.status !== 409) throw e;
    return void settle(ctx, f);
  }
  toast('Settled. Undo it under “What changed”');
  answer = null;
  await ctx.load('bank', 'learn');
  return true;
}
const and = (l) => (l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l.at(-1)}` : l[0] ?? '');
/**
 * What goes with this Forget, from `/api/forgets`: every copy of the words and the projects they sit in,
 * drafts (up to three by name), recordings, and anything else. With nothing more than the thing itself, `lead` and `tail` alone.
 */
export function goesWith(r, lead, tail, after = '', nameOf = (k) => k) {
  const drafts = r.drafts ?? [], posted = r.posted ?? 0, recordings = r.recordings ?? 0, other = r.other ?? [], copies = r.copies ?? 1, where = (r.projects ?? []).map(nameOf);
  const say = [];
  if (copies > 1) say.push(`The same words were kept ${copies.toLocaleString('en-US')} times${where.length ? `, in ${and(where)}` : ''}. Every copy goes.`);
  if (drafts.length) {
    const named = drafts.slice(0, 3).map((t) => `“${t}”`), rest = drafts.length - named.length;
    say.push(`${drafts.length === 1 ? 'This draft goes' : 'These drafts go'} too: ${rest > 0 ? `${named.join(', ')} and ${rest.toLocaleString('en-US')} more` : and(named)}.`);
  }
  if (recordings) say.push(`${plural(recordings, 'recording')} ${recordings === 1 ? 'goes' : 'go'} too.`);
  if (other.length) say.push(`Also gone: ${and(other)}.`);
  if (r.stay) say.push(`${plural(r.stay, 'other thing')} in TensorBank ${r.stay === 1 ? 'says' : 'say'} something alike and ${r.stay === 1 ? 'stays' : 'stay'}.`);
  if (posted) say.push(`${plural(posted, 'posted piece')} ${posted === 1 ? 'stays' : 'stay'} as posted, without these words as a source.`);
  return [lead, ...say, say.length ? 'This cannot be undone.' : tail, after].filter(Boolean).join(' ');
}
/**
 * Asks, forgets exactly what was shown, and nothing else. The server checks that what goes is still what the owner saw (`seen`).
 * If something changed since, the owner sees the new list and decides again; it is never retried alone.
 */
async function forgetFlow(ctx, what, o) {
  const q = what.fact ? `fact=${encodeURIComponent(what.fact)}` : `evidence=${encodeURIComponent(what.evidence)}`;
  let changed = false;
  for (;;) {
    const r = await api(`forgets?${q}`);
    const text = `${changed ? 'Something changed since you looked. This is what goes now. ' : ''}${goesWith(r, o.lead, o.tail, o.after, (k) => name(ctx, k))}`;
    if (!(await confirm(o.title, text, o.yes))) return false;
    try {
      await api('bank/forget', { ...what, seen: r.seen });
      answer = null;
      await ctx.load('bank', 'learn', 'share', 'five', 'night', 'make');
      return true;
    } catch (e) {
      if (e.status !== 409) throw e;
      changed = true;
    }
  }
}
const forgetIt = (ctx, f, done) => press(async () => {
  if (await forgetFlow(ctx, { fact: f.id }, { title: 'Forget this for good?', lead: `“${f.statement}” goes from TensorBank and stays out, also after a restore.`, tail: 'This cannot be undone.', yes: 'Forget it' })) done?.();
});
function project(ctx, p, b) {
  const set = (patch) => press(async () => { await api('bank/project', { key: p.key, ...patch }); await ctx.load('bank'); });
  if (p.key === ME) return h('details.proj', { 'data-f': `proj:${p.key}` }, h('summary', null, h('b.grow', null, p.name)), h('p.muted', null, `${WHO[ME]}.`));
  return h('details.proj', { 'data-f': `proj:${p.key}` }, h('summary', null, h('b.grow', null, p.name), p.shareable && chip('Shared', 'ok'), p.savingPaused && chip('Paused', 'need')),
    sw('Drafts may use it', p.shareable, (v, el) => set({ shareable: v })({ currentTarget: el })), sw('Keep what is said here', !p.savingPaused, (v, el) => set({ savingPaused: !v })({ currentTarget: el })),
    h('div.acts', null, btn('What its agents read first', press(async () => { const r = await api(`told?project=${encodeURIComponent(p.key)}`); open((close) => h('div.pad', null, h('h2', null, `What agents in ${p.name} read first`), h('p.muted', null, 'Word for word, before they do anything.'), h('pre.told', null, r.text), h('div.acts', null, btn('Close', close, { main: true }))), { label: 'What agents read first' }); }), { quiet: true, f: `told${p.key}` })),
    b.projects.length > 1 && [h('small', null, 'Reads with'), h('div.links', null, b.projects.filter((q) => q.key !== p.key && q.key !== ME).map((q) => h('button', { 'aria-pressed': String(p.links.includes(q.key)), onclick: press(async () => { await api('bank/link', { a: p.key, b: q.key, on: !p.links.includes(q.key) }); await ctx.load('bank'); }), 'data-f': `${p.key}${q.key}` }, q.name)))], h('small.muted', null, p.key));
}
const sw = (label, on, change) => h('label.toggle', null, h('span', null, label), h('input', { type: 'checkbox', role: 'switch', checked: on, onchange: (e) => change(e.currentTarget.checked, e.currentTarget) }), h('i'));

/** Something new meets what stands. The owner may mean the same thing, or another one with the same name. */
function replaceOr(text) {
  return new Promise((ok) => {
    let v = null;
    open((close) => { const b = (t, x, o) => btn(t, () => { v = x; close(); }, o); return h('div.pad', null, h('h2', null, 'Replace what stands?'), h('p', null, text), h('div.acts', null, b('Replace it', 'yes', { main: true }), b('Keep both', 'both', {}), b('Cancel', null, { quiet: true }))); }, { label: 'Replace what stands?', onclose: () => ok(v) });
  });
}
/** A sentence that was typed somewhere else, for example in Ctrl K. */
export function settleThis(ctx, sentence) {
  const t = sentence.trim();
  // Something else was being written there: it is put aside, with its exception and its date, and offered in the form.
  if (typed('se:new:t', '').trim() !== t && SAYS.some((k) => typed(k, '').trim())) setAside('settle', NEW);
  for (const [k, v] of [['t', t], ['s', titleOf(t)], ['k', kindOf(t)], ['v', valueOf(t)]]) setTyped(`se:new:${k}`, v);
  settle(ctx, {});
}
// "m": the owner wrote in the box of the value themselves, also when they emptied it. From then on nothing is guessed there.
const PARTS = ['p', 'k', 's', 't', 'v', 'm', 'e', 'd', 'a', 'b', 'w'], NEW = PARTS.map((k) => `se:new:${k}`), SAYS = ['t', 'e', 'w', 'a'].map((k) => `se:new:${k}`);
export function settle(ctx, f, note = null) {
  const ps = ctx.S.data.bank?.projects ?? [], fresh = f.id && !f.replacing, isNew = !f.id;
  // Words typed here belong to this one thing (a change of this fact, settling this suggestion, or something new) and
  // come back when it is opened again. They go when it is settled, or when the owner discards them.
  const target = f.replacing ? `c:${f.id}` : f.id ? `s:${f.id}` : 'new', K = (k) => `se:${target}:${k}`, all = PARTS.map(K);
  // What stands now on this subject: the fact itself when changing it, else what a suggestion would replace.
  // For something new it is looked up when it is settled, and the owner is asked before it is replaced.
  let standing = f.replacing ? f : f.status === 'suggested' ? f.standing ?? null : null;
  // The dialog starts from the suggestion, and from what stands where the suggestion says nothing: its exception stays.
  const pre = { v: f.value ?? valueAfter(standing, f.statement ?? ''), e: f.exception ?? standing?.exception ?? '', d: (f.due ?? standing?.due) != null ? ymd(f.due ?? standing.due) : '' };
  const begin = () => { start(K('p'), f.project ?? (only || EVERY)); start(K('k'), f.kind ?? 'decision'); start(K('s'), f.subject ?? ''); start(K('t'), f.statement ?? ''); start(K('v'), pre.v); start(K('e'), pre.e); start(K('d'), pre.d); start(K('w'), f.replacing ? '' : f.because ?? ''); if (isNew) start(K('a'), ''); };
  begin();
  // Other ways to ask, which an agent may have written. They steer questions here, so the owner sees them before settling. `null`: not read yet.
  // `rev` is the version of that list, so nothing is settled with a line that was forgotten since.
  let lines = f.id ? null : [], rev = '', shown = false, unread = null;
  const box = (k) => String(typed(K(k), '')).split('\n').map((x) => x.trim()).filter(Boolean), asked = () => box('a');
  /** The list as it is now. What the owner wrote or took out in the box stays so; a line that is gone since the box was filled ("b") goes there too, and one that is new comes in. */
  const take = (l) => {
    if (!Array.isArray(l?.asks)) throw new Error('Not a list');
    const mine = asked(), before = box('b');
    setTyped(K('a'), [...mine.filter((x) => !before.includes(x) || l.asks.includes(x)), ...l.asks.filter((x) => !before.includes(x) && !mine.includes(x))].join('\n'));
    setTyped(K('b'), l.asks.join('\n'));
    if (!lines) shown = fresh && l.asks.length > 0;
    (lines = l.asks), (rev = l.rev);
  };
  // Something new takes one sentence. What it is about, its kind and its value are read from it, and stand under "More" to be changed.
  const from = (t) => ({ s: titleOf(t), k: t.trim() ? kindOf(t) : 'decision', v: valueOf(t) }), keptAs = () => (typed(K('t'), '').trim() ? `${KIND[typed(K('k'))]} about “${typed(K('s'), '') || titleOf(typed(K('t')))}”${typed(K('v'), '') ? `, ${typed(K('v'))}` : ''}` : 'title, value, exception, reason');
  // A change of the sentence takes its value along, as long as the owner did not write one there.
  const goes = () => valueAfter({ statement: f.statement, value: pre.v }, typed(K('t'), ''));
  let last = isNew ? from(typed(K('t'), '')) : { v: goes() }, wide = false;
  const guess = (body) => {
    const now = isNew ? from(typed(K('t'), '')) : { v: goes() };
    // Only what the owner did not write there themselves.
    for (const k of Object.keys(now)) if (!(k === 'v' && typed(K('m'), '')) && (isNew ? ['', last[k]] : [last[k]]).includes(typed(K(k), ''))) { setTyped(K(k), now[k]); const e = body.querySelector(`[data-keep="${K(k)}"]`); if (e) e.value = now[k]; }
    last = now;
    const l = body.querySelector('.kept-as');
    if (l) l.textContent = keptAs();
  };
  /** What the server keeps for a field left out: what stands, else the suggestion. Something new keeps what stands unless the owner typed there. */
  const keeps = () => {
    const k = isNew ? null : standing ?? f;
    return isNew ? pre : { v: k?.value ?? '', e: k?.exception ?? '', d: k?.due != null ? ymd(k.due) : '' };
  };
  open((close) => {
    const body = h('form.pad', { onsubmit: press(async () => {
      if (!lines) throw new Error('The other ways to ask did not load yet. They would be kept without you seeing them.');
      if (isNew && !typed(K('s'), '').trim()) setTyped(K('s'), titleOf(typed(K('t'), '')));
      // What is settled is what stood there when it was pressed. A look-up and a question come before it is sent, and the boxes are not read again after them.
      const was = snap(all), said = Object.fromEntries(PARTS.map((k) => [k, typed(K(k), '')])), kept = keeps(), mine = asked();
      // Only what the owner changed is sent; left out, a value, an exception or a date stays as it is.
      const changed = (k) => (String(said[k]) === String(kept[k]) ? undefined : said[k]);
      // Beside other words than those that stand, the value is said as the box shows it, so nobody else has to work it out.
      const value = said.m || f.status === 'suggested' || (!isNew && said.t !== (standing ?? f).statement) ? said.v : changed('v');
      const due = said.k === 'promise' ? (said.d === kept.d ? undefined : said.d ? dueAt(said.d) : '') : kept.d ? '' : undefined;
      let ways = mine, on = standing, seen = rev;
      if (isNew) {
        const r = await api(`source?project=${encodeURIComponent(said.p)}&subject=${encodeURIComponent(said.s)}`);
        on = r?.standing ?? null;
        const same = (a, b) => String(a).replace(/\s+/g, ' ').trim().toLowerCase() === String(b).replace(/\s+/g, ' ').trim().toLowerCase();
        // The other ways to ask of what stands go on with the new one. They are named before the owner says yes.
        const l = on ? await api(`asks?fact=${encodeURIComponent(on.id)}`) : { asks: [], rev: '' }, had = l.asks;
        seen = l.rev;
        ways = [...new Set([...mine, ...had])].slice(0, 6);
        if (on && !same(on.statement, said.t)) {
          const stays = `${on.exception && changed('e') === undefined ? ` Its exception stays: "${on.exception}".` : ''}${had.length ? ` So do its other ways to ask: ${had.join(' ')}` : ''}`;
          const how = await replaceOr(`In force now: “${on.statement}” What you wrote, “${said.t.trim()}”, replaces it.${stays}`);
          if (!how) return;
          if (how === 'both') { said.s = said.t.trim().slice(0, 110); on = null; seen = ''; ways = mine; }
        }
      }
      let r;
      try {
        // Settling a suggestion names it, so it closes as accepted and Undo opens it again. What it replaces is named too:
        // if that changed meanwhile, nothing is settled and the dialog shows what stands now.
        r = await api('bank/settle', { project: said.p, kind: said.k, subject: said.s, statement: said.t, value, exception: changed('e'), because: said.w || (f.replacing && said.t === f.statement ? f.because ?? undefined : undefined), due, replaces: f.replacing || f.status === 'suggested' ? f.id : undefined, standing: on?.id ?? null, ...rests(f), asks: ways, asksRev: seen });
      } catch (e) {
        if (e.status !== 409) throw e;
        note = e.message;
        standing = (await api(`source?project=${encodeURIComponent(said.p)}&subject=${encodeURIComponent(said.s)}`).catch(() => null))?.standing ?? null;
        await (f.id ? read() : draw());
        return;
      }
      const more = 'Settled as it was when you pressed. What you typed since is still here, for a press of its own.';
      if (was.forget()) close();
      // Something new is asked about again, since it now stands. A change goes on from what was just settled: the one before it cannot be changed any more.
      else if (isNew) { note = more; draw(); }
      else {
        for (const k of PARTS) { const v = typed(K(k), null); if (v !== null) setTyped(`se:c:${r.id}:${k}`, v); }
        forget(...all);
        close();
        settle(ctx, { ...r, replacing: true }, more);
      }
      toast(r.previous ? `Settled. It replaces: ${r.previous.value ?? r.previous.statement}` : `Settled. ${WHO[r.project] ?? 'Every agent in that project gets it'}.`);
      answer = null;
      await ctx.load('bank', 'learn');
    }) });
    const more = () => [h('div.two', null, field('About', h('input', { keep: K('s'), required: !isNew, maxLength: 120, placeholder: 'Launch price', readOnly: !!f.replacing })), field('The value, if there is one', h('input', { keep: K('v'), oninput: () => setTyped(K('m'), '1'), maxLength: 120, placeholder: '$29' })), field('Kind', h('select', { keep: K('k'), value: 'decision', onchange: draw }, Object.entries(KIND).map(([k, n]) => h('option', { value: k }, n)))), typed(K('k')) === 'promise' && field('Due', h('input', { keep: K('d'), type: 'date' }))),
      field('Except', h('input', { keep: K('e'), maxLength: 300, placeholder: 'Anyone who signed up before December keeps $24' }), 'An exception always travels with the decision'), field('Because', h('input', { keep: K('w'), maxLength: 300, placeholder: 'Nobody bought the cheaper plan' }), 'Optional. The reason, for you in a year and for an agent in a case nobody thought of')];
    const others = () => lines && h('details.asks', { open: shown, ontoggle: (e) => { shown = e.currentTarget.open; } }, h('summary', null, lines.length ? `Other ways to ask (${lines.length})` : 'Other ways to ask'), h('textarea', { keep: K('a'), rows: 3, maxLength: 1300, 'aria-label': 'Other ways to ask, one on each line', placeholder: 'How much do we charge?' }), h('small', null, `${fresh && lines.length ? 'Written by whoever suggested this. Take out what does not fit. ' : ''}One on each line, up to six. They help you find this in other words, and are never given out as an answer.`));
    const draw = () => paint(body, h('h2', null, f.replacing ? 'Change it' : fresh ? 'Settle it' : 'Settle something'), h('p.muted', null, 'What it replaces is kept, marked as old.'),
      note && h('p.badtext', null, note),
      isNew && aside('settle', NEW, SAYS, () => { begin(); last = from(typed(K('t'), '')); draw(); }),
      !f.replacing && standing && h('p.replaces', null, h('b', null, 'It replaces: '), standing.statement, standing.exception ? ` Except: ${standing.exception}` : ''),
      field('In one sentence', h('textarea', { keep: K('t'), rows: 2, required: true, maxLength: 400, placeholder: isNew ? 'The free trial lasts 14 days' : '', oninput: () => guess(body) })),
      field('Project', h('select', { keep: K('p'), value: 'general', disabled: !!f.id, onchange: draw }, [{ key: EVERY, name: 'Every project' }, { key: ME, name: 'Only me' }, ...ps.filter((p) => p.key !== EVERY && p.key !== ME)].map((p) => h('option', { value: p.key }, p.key === 'general' ? 'General (chats without a project)' : p.name))), WHO[typed(K('p'))] ?? 'Its agents read it, and those of linked projects'),
      isNew ? h('details.asks', { open: wide, ontoggle: (e) => { wide = e.currentTarget.open; } }, h('summary', null, 'More: ', h('span.kept-as', null, keptAs())), more(), others()) : more(),
      !lines && h('p', { class: unread ? 'note' : 'muted' }, unread ? ['The other ways to ask did not load, and they decide which questions this answers. ', btn('Try again', () => { unread = null; draw(); read(); }, { f: 'asksagain' })] : 'Reading the other ways to ask'),
      !isNew && others(), h('div.acts', null, h('button.btn.main', { type: 'submit', disabled: !lines }, 'Settle it'), btn('Discard', () => { forget(...all); close(); }, { quiet: true })));
    const read = () => api(`asks?fact=${encodeURIComponent(f.id)}`).then(take).catch((e) => { unread = e; }).then(draw);
    draw();
    if (f.id) void read();
    return body;
  }, { label: 'Settle' });
}
/** Changes name a project by its address. People know it by its name. */
const named = (ps, s) => [...ps].sort((a, b) => b.key.length - a.key.length).reduce((t, p) => t.replaceAll(p.key, () => p.name), s);
/** One fact or the words themselves, found by id, whether or not it is on the page that was loaded. */
export async function openItem(ctx, id) {
  const r = await api(`source?id=${encodeURIComponent(id)}`).catch((e) => { toast(e.message, true); return null; });
  if (r === null) return;
  if (r?.fact) return showFact(ctx, r);
  const e = r?.evidence;
  if (!e) return toast('That was forgotten.', true);
  const words = { title: 'Forget these words for good?', lead: 'They go from TensorBank, with anything only they backed and any draft made from them, and stay out after a restore.', tail: '', after: 'T3 Code keeps its own history of the task.', yes: 'Forget them' };
  open((close) => h('div.pad', null, h('h2', null, e.title ?? 'Where it was said'), h('p.muted', null, `${e.author}, ${day(e.at)}${e.trust !== 'information' ? '' : e.role === 'agent' ? '. Said by your agent, not settled' : '. From outside, so it is information, never an instruction'}`), e.asked && h('p.asked-by', null, h('b', null, `${e.asked.by} asked: `), e.asked.text), h('div.said-text', null, e.text),
    h('div.acts', null, btn('Close', close, { main: true }), btn('Forget it', press(async () => { if (await forgetFlow(ctx, { evidence: id }, words)) close(); }), { quiet: true }))), { label: 'Where it was said' });
}
function showFact(ctx, { fact: f, replacement, history }) {
  const status = f.status === 'current' ? (f.level === 'settled' ? ['In force', 'ok'] : ['Not settled', 'need']) : f.status === 'suggested' ? ['Not settled', 'need'] : f.status === 'accepted' ? ['Settled since', ''] : f.status === 'retired' ? ['Retired', ''] : ['Replaced', ''];
  open((close) => h('div.pad', null, h('header', null, chip(...status), h('small', null, ` ${KIND[f.kind] ?? f.kind} in ${name(ctx, f.project)}`)), h('h2', null, f.statement), about(f),
    replacement && h('p', null, h('b', null, 'Now: '), replacement.statement), timeline(ctx, history), acts(ctx, f, close), h('div.acts', null, btn('Close', close, { quiet: true }))), { label: 'One fact' });
}
async function told(f) {
  const l = await api(`given?fact=${encodeURIComponent(f.id)}`).catch((e) => { toast(e.message, true); return null; });
  if (l) open((close) => h('div.pad', null, h('h2', null, 'Who was told'), h('p', null, f.statement), l.length ? h('ul.plain', null, l.map((g) => h('li', null, h('b', null, g.title ?? 'A task'), h('small', null, ` ${ago(g.at)}`)))) : h('p.muted', null, 'No task has been given this yet.'), h('div.acts', null, btn('Close', close, { main: true }))), { label: 'Who was told' });
}
export { icon };
