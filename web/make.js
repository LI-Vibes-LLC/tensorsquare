// Make: what the owner's agents are doing in T3 Code, and what is waiting for the owner.
import { ago, api, aside, btn, chip, chosen, copy, field, forget, h, icon, lost, onHeld, open, paint, pid, places, plural, press, setAside, setTyped, snap, start, T3, toast, typed, word } from './ui.js';
import { oneLine } from './settings.js';
import { wants } from './agents.js';
import { reportWaits } from './report.js';

export const MOVING = ['preparing', 'queued', 'starting', 'running'];
export const STATUS = { preparing: 'Getting ready', queued: 'In line', starting: 'Starting', running: 'Working', waiting: 'Waiting for you', completed: 'Finished', idle: 'Finished', failed: 'Stopped with an error', interrupted: 'Cut off before it finished', cancelled: 'Stopped before it finished' };
/** Only these count as finished. Anything else that is not moving did not finish, so it needs a look. */
const DONE = ['completed', 'idle'];
const WEEK = 7 * 86_400_000;
let allWishes = false;
const recent = (t) => t.updated_at > Date.now() - WEEK;
/** need, run or done, the same for the Square and for the list. */
export const light = (t, waiting = false) => (t.waiting || waiting ? 'need' : MOVING.includes(t.status) ? 'run' : DONE.includes(t.status) ? 'done' : 'need');
const stopped = (t) => !t.waiting && !MOVING.includes(t.status) && !DONE.includes(t.status);
/** A machine that cannot be used now: not reachable, or this Square has no sign-in for it. Never "Working" then. */
export const trouble = (m) => m.status !== 'ok' || m.signedIn !== true;
/** Asked to sign in again, rather than offline. */
export const signIn = (m) => m.status === 'signin' || (m.status === 'ok' && m.signedIn !== true);
export const DEMO = 'This is the demo. Install the Square to connect T3 Code.';
/** The address of T3 Code, and the way to it. The demo has none. */
export const connectForm = (ctx, key, at = T3.at) => ctx.S.demo ? h('p.muted', null, DEMO) : h('form.inline', { onsubmit: press(async () => { const r = await api('t3/connect', { address: typed(key, at) }); location.href = r.url; }) }, h('input', { keep: key, required: true, value: typed(key, at), placeholder: T3.like, 'aria-label': 'T3 Code address' }), h('button.btn.main', { type: 'submit' }, 'Connect'));

export function lights(d, ctx) {
  const m = d.make;
  if (!m) return [];
  const waiting = new Set([...m.questions.filter((q) => q.state !== 'sending').map((q) => `${q.machine}/${q.thread_id}`), ...(m.wants ?? []).map((x) => `${x.machine}/${x.thread}`)]), known = new Set(m.tasks.filter(recent).map((t) => `${t.machine}/${t.thread_id}`));
  // One that wants something and belongs to no task here has a light of its own.
  return [...(m.wants ?? []).filter((x) => !known.has(`${x.machine}/${x.thread}`)).map((x) => ({ state: 'need', title: `${x.who} asks for your word`, go: () => ctx.go('make') })), ...(m.shorter ?? []).map((x) => ({ state: 'need', title: 'An answer of yours is too long to settle', go: () => ctx.go('make') })), ...m.tasks.filter(recent).map((t) => ({ state: light(t, waiting.has(`${t.machine}/${t.thread_id}`)), title: t.title, go: () => openTask(ctx, t.machine, t.thread_id) }))]
    .sort((a, b) => 'nrd'.indexOf(a.state[0]) - 'nrd'.indexOf(b.state[0]));
}
/** When this browser last had the Square open, before this visit. A visit goes on while the page is looked at, and half an hour after. */
const visit = (() => {
  let was = null;
  try {
    const o = JSON.parse(localStorage.getItem('visit') ?? 'null'), now = Date.now();
    was = o && now - o.last > 1_800_000 ? o.last : o?.was ?? null;
    const tick = () => { if (document.visibilityState !== 'hidden') localStorage.setItem('visit', JSON.stringify({ was, last: Date.now() })); };
    tick();
    setInterval(tick, 60_000);
  } catch { /* no storage: it says what happened this week */ }
  return was;
})();
const when = (t) => { const d = new Date(t), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 86_400_000); return days === 0 ? `since ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}` : days === 1 ? 'since yesterday' : days < 7 ? `since ${d.toLocaleDateString('en-US', { weekday: 'long' })}` : null; };
export function headline(d, need) {
  const from = visit && when(visit), fresh = (d.make?.tasks ?? []).filter((x) => from && x.updated_at > visit && !x.waiting && DONE.includes(x.status)).length;
  const t = d.make?.tasks ?? [], done = t.filter((x) => recent(x) && !x.waiting && DONE.includes(x.status)).length, off = t.filter((x) => recent(x) && stopped(x)).length, run = t.filter((x) => MOVING.includes(x.status)).length;
  const a = from && done ? (fresh ? `${word(fresh)} ${fresh === 1 ? 'thing' : 'things'} finished ${from}.` : `Nothing new finished ${from}.`) : done ? `${word(done)} ${done === 1 ? 'thing' : 'things'} finished this week.` : off ? `${word(off)} ${off === 1 ? 'thing' : 'things'} did not finish.` : run ? `${word(run)} ${run === 1 ? 'thing is' : 'things are'} under way.` : 'Your agents are free.';
  return [a, need ? `${word(need)} ${need === 1 ? 'needs' : 'need'} you.` : run && done ? `${word(run)} under way.` : t.length ? 'Nothing needs you.' : 'Give them something to do.'];
}

export function panel(ctx) {
  const m = ctx.S.data.make;
  if (!m.machines.length) return firstRun(ctx);
  // Restored to a new machine, or signed out in T3 Code: say so before anything else, with the way back.
  const unsigned = ctx.S.demo ? [] : m.machines.filter((x) => x.status === 'ok' && x.signedIn !== true);
  const moving = m.tasks.filter((t) => MOVING.includes(t.status) && !t.waiting), off = m.tasks.filter((t) => recent(t) && stopped(t)), all = m.tasks.filter((t) => !t.waiting && DONE.includes(t.status)), done = all.slice(0, 8);
  // Nothing is left out without saying so: the list here is short, and the server sends only the newest tasks.
  const shown = m.tasks.filter((t) => t.waiting).length + moving.length + off.length + done.length, more = Math.max(m.tasksTotal ?? m.tasks.length, m.tasks.length) - shown;
  return [
    unsigned.map((x) => h('article.ask', null, h('header', null, h('i.sq.need'), h('span.grow', null, h('b', null, `${x.label}: Sign in again`))), h('p', null, 'This Square has no sign-in for it, so nothing there can be read or started.'), connectForm(ctx, x.base ? `t3addr:${x.base}` : 't3addr', x.base ?? T3.at))),
    // An agent that stands still comes before anything of ours.
    m.questions.map((q) => question(ctx, q)),
    wants(ctx, m.wants ?? []),
    reportWaits(ctx, m.report),
    (m.shorter ?? []).map((x) => shorter(ctx, x)),
    m.tasks.filter((t) => t.permit).map((t) => permit(ctx, t)),
    (m.trouble ?? []).length > 0 && h('section.trouble', null, h('h3', null, 'Something stopped'), h('ul.rows', null, m.trouble.map((x) => h('li.said', null, h('i.sq.need'), h('span.grow', null, h('b', null, x.what), h('small', null, x.more)),
      x.go === 'backup' ? btn('Back up now', press(async () => { await api('copy/make', {}); await ctx.load('make', 'settings'); }, 'Backed up and checked'), { f: x.id }) : x.go === 'settings' ? btn('Settings', () => ctx.go('settings'), { f: x.id }) : null, btn('Seen', press(async () => { await api('trouble/hide', { id: x.id }); await ctx.load('make'); }), { quiet: true, f: `${x.id}x` }))))),
    !m.offered && (m.memory ?? []).filter((x) => !x.on && !x.other).map((x) => h('article.ask', null, h('header', null, h('i.sq.need'), h('span.grow', null, h('b', null, 'Give your agents the memory'))), h('p', null, `One press, and every agent in ${x.label} reads what you settled and can look the rest up. It also adds to the settings of Claude Code and Codex, so that lookups do not stop at you and helpers hear your rules too. You can take it all back in Settings.`),
      h('p.muted', null, 'This needs Full access in T3 Code. Without it, one line pasted into a terminal does the same.'),
      h('footer', null, h('span.grow'), btn('Not now', press(async () => { await api('trouble/hide', { id: 'memory' }); await ctx.load('make'); }, 'It stays in Settings, under Your machines'), { quiet: true, f: `memno${x.machine}` }), btn('One line instead', () => oneLine(ctx), { quiet: true, f: `line${x.machine}` }), btn('Do it', press(async () => { const r = await api('t3/memory', { machine: x.machine }); await ctx.load('make', 'settings'); toast(r.missed?.length ? `Done, but not in ${r.missed.slice(0, 3).join(', ')}. Settings says why` : 'Done. Agents you start from now on have it'); }), { main: true, f: `mem${x.machine}` })))),
    (m.memory ?? []).some((x) => x.on) && m.settled === 0 && !m.quiet && h('article.ask', null, h('header', null, h('i.sq.need'), h('span.grow', null, h('b', null, 'Your agents have the memory, and it is empty'))), h('p', null, 'Pick a rule or two that all of them should keep. It takes one press each.'), h('footer', null, h('span.grow'), btn('Not now', press(async () => { await api('trouble/hide', { id: 'rules' }); await ctx.load('make'); }), { quiet: true, f: 'rulesno' }), btn('Show me', () => ctx.go('bank'), { main: true, f: 'firstrules' }))),
    // Settled, connected, and nobody has seen it work yet. The shortest proof there is.
    m.proven === false && m.settled > 0 && m.projects?.length > 0 && (m.memory ?? []).some((x) => x.on) && h('article.ask', null, h('header', null, h('i.sq.need'), h('span.grow', null, h('b', null, 'See it work'))), h('p', null, 'Ask an agent what it knows, before you told it anything. It takes a few seconds and changes nothing.'),
      h('footer', null, h('span.grow'), btn('Not now', press(async () => { await api('trouble/hide', { id: 'proof' }); await ctx.load('make'); }), { quiet: true, f: 'proofno' }), btn('Ask one', () => askOne(ctx), { main: true, f: 'proof' }))),
    starter(ctx),
    off.length ? [h('h3', null, 'Did not finish'), h('ul.rows', null, off.map((t) => row(ctx, t)))] : null,
    moving.length ? [h('h3', null, 'Under way'), h('ul.rows', null, moving.map((t) => row(ctx, t)))] : null,
    done.length ? [h('h3', null, 'Finished'), h('ul.rows', null, done.map((t) => row(ctx, t)))] : null,
    more > 0 && h('p.muted', null, `${plural(more, 'more task')} not shown here. Search at the top finds any of them.`),
    m.unnamed > 0 && h('p.muted', null, `${plural(m.unnamed, 'finished task is', 'finished tasks are')} in a project T3 Code does not list, so TensorBank does not have what was said there.`),
    ctx.S.me.settings.more !== false && leftovers(ctx, m.leftovers),
    setupLeft(ctx),
  ];
}
const row = (ctx, t) => h('li', null, h('button.row', { 'data-f': t.thread_id, onclick: () => openTask(ctx, t.machine, t.thread_id) },
  h('i.sq', { class: light(t) }), h('span.grow', null, h('b', null, t.title), h('small', null, `${t.agent ?? 'Agent'}${ctx.S.data.make.machines.length > 1 ? ` on ${t.machine_label}` : ''}. ${STATUS[t.status] ?? t.status}, ${ago(t.updated_at)}`), t.asks && h('small.asks', null, `It asks: “${cut(t.asks, 160)}”`), tried(t)), icon('back', 'turn')));
const HOW = { passed: 'Tests passed after the last change', failed: 'The last tests did not pass', tests: 'Tests ran after the last change', ran: 'Tried after the last change', none: 'Nothing was run after the last change' };
/** One fact about finished work, so the owner knows which one to open first. Not a judgement: words and pictures need no run. */
function tried(t) {
  const x = t.tried && DONE.includes(t.status) ? JSON.parse(t.tried) : null;
  return x && h('small.tried', { class: x.how === 'failed' || (x.how === 'none' && !x.page && x.files > 1) ? 'unrun' : '' }, `${plural(x.files, 'file')} changed. ${x.page && x.how === 'none' ? 'Only pages and styles: have a look' : HOW[x.how]}`);
}

const local = () => ['localhost', '127.0.0.1'].includes(location.hostname);
/** The address of T3 Code that this very browser can open, or null. From another device only the private one opens. A page at 127.0.0.1 on a Mac, Windows or a phone, while the Square runs on Linux, came through a tunnel or a virtual machine: then nobody knows, so it is offered (`sure` false) and never gone to by itself. */
export function t3At(r, sure = true) {
  const same = local() && (!r?.linux || (/Linux/.test(navigator.platform) && !/Android/.test(navigator.userAgent)));
  return r?.again ?? (same ? r?.here : r?.private ?? (local() && !sure ? r?.here : null)) ?? null;
}
/** What was found on the machine this Square runs on: asked once. `null`: nothing, or not asked yet. */
let near = null, asked = false;
function lookNear(ctx) {
  if (asked || ctx.S.demo) return;
  asked = true;
  api('t3here').then((r) => {
    // Offered, and not sure: this page came through a tunnel, and T3 Code comes to this browser only if it has one too.
    near = r.here ? { at: t3At(r, false), port: !t3At(r) && new URL(r.here).port } : null;
    if (near?.at && typed('t3addr', null) === null) setTyped('t3addr', near.at);
    if (near) ctx.render();
  }).catch(() => undefined);
}

/** What is done and what is next, as the server sees it (src/setup.ts). The same list for this screen, for the command line and for an agent that helps. It costs the server a look at the machine, so it is asked for rarely. */
let setup = null, setupAt = 0, alsoDraw = null;
const gotSetup = (ctx, r) => { const was = JSON.stringify(setup); setup = r; setupAt = Date.now(); if (JSON.stringify(r) !== was) { ctx.render(); alsoDraw?.(); } };
function lookSetup(ctx, every) {
  if (ctx.S.demo || Date.now() - setupAt < every) return;
  setupAt = Date.now();
  api('setup').then((r) => gotSetup(ctx, r)).catch(() => undefined);
}
const lookAgain = (ctx) => btn('Look again', press(async () => gotSetup(ctx, await api('setup'))), { quiet: true, f: 'setuplook' });
/** What a step needs here, beside its words. The others have a line to copy. */
const HERE = {
  t3: (ctx) => { const m = ctx.S.data.make.machines.find((x) => !x.via); return !m ? [connectForm(ctx, 't3addr'), h('p.muted', null, near?.at ? (near.port ? ['Found on the machine of your Square. If you came here through ssh -L, that line needs ', h('code', null, `-L ${near.port}:127.0.0.1:${near.port}`), ' as well. Then press Connect.'] : 'Found on this machine. Press Connect.') : T3.hint)] : m.base && (signIn(m) || m.canAct === false) && btn('Connect again', press(async () => { location.href = (await api('t3/connect', { address: m.base })).url; }), { main: true, f: 'setupt3' }); },
  memory: (ctx, x) => (x.run ? btn('Do it', press(async () => { const r = await api('t3/memory', { machine: ctx.S.data.make.memory.find((m) => !m.on && !m.other)?.machine }); await ctx.load('make', 'settings'); gotSetup(ctx, await api('setup')); toast(r.missed?.length ? `Done, but not in ${r.missed.slice(0, 3).join(', ')}. Settings says why` : 'Done. Agents you start from now on have it'); }), { main: true, f: 'setupmem' }) : btn('One line for a terminal', () => oneLine(ctx), { f: 'firstline' })),
  rules: (ctx) => btn('Show me some', () => ctx.go('bank'), { f: 'firstrules' }),
  key: (ctx) => btn('Settings', () => ctx.go('settings'), { f: 'setupkey' }),
  nights: (ctx) => btn('Settings', () => ctx.go('settings'), { f: 'setupnights' }),
  proof: (ctx) => ctx.S.data.make.projects.length > 0 && btn('Ask one', () => askOne(ctx), { f: 'setupproof' }),
};
/** The list. The next step and T3 Code are open, what is done is one line, and the rest is folded. */
function setupList(ctx) {
  if (!setup) return h('p.muted', null, 'Loading');
  const inside = (x) => [h('p', null, x.say),
    x.run && !x.run.command.startsWith('tensorsquare ') && h('div.oneline', null, h('code', null, x.run.command), btn('Copy it', () => copy(x.run.command, 'Copied. Paste it into a terminal on that machine'), { icon: 'copy', f: `setupc${x.step}` })),
    x.step === 'address' && x.open && h('a.btn', { href: x.open, target: '_blank', rel: 'noreferrer' }, 'Get Tailscale', icon('out')),
    x.step === 't3' && HERE.t3(ctx), h('p.muted.why', null, x.why),
    h('div.acts', null, x.step !== 't3' && HERE[x.step]?.(ctx, x), btn('Not needed', press(async () => { await api('setup/skip', { step: x.step }); await ctx.load('make'); gotSetup(ctx, await api('setup')); }), { quiet: true, f: `setupno${x.step}` }))];
  return h('ol.steps.setup', null, setup.steps.map((x) => x.done || x.skipped ? h('li.over', { class: x.done ? 'ok' : 'later' }, h('b', null, x.title), h('small', null, x.done ? x.say : 'Not needed'))
    : x.step === setup.next || x.step === 't3' ? h('li', { class: x.step === setup.next ? 'now' : '' }, h('b', null, x.title), inside(x))
    : h('li.over', null, h('details', { 'data-f': `setup:${x.step}` }, h('summary', null, h('b', null, x.title)), h('div', null, inside(x))))));
}
const some = (s) => `${s.steps.length - s.left} of ${s.steps.length}`;
function firstRun(ctx) {
  // The demo connects to nothing.
  if (ctx.S.demo) return h('div.first', null, h('h2', null, 'Light your Square'), connectForm(ctx, 't3addr'));
  lookNear(ctx);
  lookSetup(ctx, 20_000);
  return h('div.first', null, h('h2', null, setup ? `Light your Square: ${some(setup)}` : 'Light your Square'), h('p.muted', null, 'Do it here, or let an agent on that machine do it with you. Tell it: “Run tensorsquare setup and walk me through it.”'), setupList(ctx), h('div.acts', null, lookAgain(ctx)));
}
/** Once T3 Code is connected, what is left is one quiet line below everything else. */
function setupLeft(ctx) {
  if (!setup || setup.left) lookSetup(ctx, 600_000);
  if (!setup?.left) return null;
  return h('p.muted.setupleft', null, `Setting up: ${some(setup)} done. `, btn('Show what is left', () => open((close) => {
    const body = h('div.pad'), draw = () => paint(body, h('h2', null, `Setting up: ${some(setup)}`), setupList(ctx), h('div.acts', null, lookAgain(ctx), btn('Close', close, { quiet: true })));
    alsoDraw = draw;
    onHeld(body, draw);
    draw();
    return body;
  }, { label: 'Setting up', onclose: () => { alsoDraw = null; } }), { quiet: true, f: 'setupleft' }));
}
/** The shortest proof there is that the memory works. The card goes when an agent was really given something, and not because somebody opened this. */
const askOne = (ctx) => { startDialog(ctx, 'What do you know about how I want you to work here, from before I wrote this? Answer in at most five lines, close to the words you were given. Look nothing up and change nothing.'); };

/** An answer that was to hold from now on, and does not fit whole. It went out as it is. Nothing is cut for the owner, so they say in one sentence what holds. */
const shorter = (ctx, x) => {
  const settle = press(async () => {
    const statement = typed(x.id, '').trim(), was = snap([x.id]);
    if (!statement) throw new Error('Write in one sentence what holds.');
    await api('bank/settle', { project: x.project, kind: 'decision', subject: x.subject, statement, evidenceId: x.evidence, standing: x.standing?.id ?? null });
    was.forget();
    await api('trouble/hide', { id: x.id });
    await ctx.load('make', 'bank');
  }, 'Settled');
  return h('article.ask', null, h('header', null, h('i.sq.need'), h('span.grow', null, x.title ? `Your answer in ${x.title} went out, and nothing is settled yet` : 'Your answer went out, and nothing is settled yet'), h('small', null, ago(x.at))),
    h('p', null, 'It is too long to hold as one decision, and half of it could say something else. What holds from now on, in one sentence?'), h('details', { 'data-f': `d${x.id}` }, h('summary', null, x.question), h('p.told', null, x.said)),
    x.standing && h('p.known', null, h('b', null, 'It replaces: '), x.standing.statement, x.standing.exception ? ` Except: ${x.standing.exception} That exception stays.` : ''),
    h('textarea', { keep: x.id, rows: 2, maxLength: 400, 'aria-label': 'What holds, in one sentence' }),
    h('footer', null, h('span.grow'), btn('Settle nothing', press(async () => { await api('trouble/hide', { id: x.id }); await ctx.load('make'); }), { quiet: true, f: `no${x.id}` }), btn('Settle it', settle, { main: true, f: `yes${x.id}` })));
};

/** An agent that waits and asked no question wants a yes to something it is about to do. T3 Code gives that yes to nobody but the owner, in T3 Code itself, so this leads there. */
const permit = (ctx, t) => h('article.ask', null, h('header', null, h('i.sq.need'), h('span.grow', null, `${t.agent ?? 'An agent'} is waiting in `, h('button.plain', { onclick: () => openTask(ctx, t.machine, t.thread_id) }, t.title)), h('small', null, ago(t.updated_at))),
  h('p', null, 'It wants to do something that needs your yes. T3 Code asks you for it.'), t.link && h('footer', null, h('span.grow'), h('a.btn', { href: t.link, 'data-f': `permit${t.thread_id}` }, 'Open in T3 Code', icon('out'))));
export function question(ctx, q) {
  const sending = q.state === 'sending', one = q.asked.length === 1, k = (a) => `q:${q.id}:${a.id}`;
  // What was typed here, or what was sent and came back: undone, refused, or cut off by a restart.
  const mine = (a) => typed(k(a), q.answer?.[a.id] ?? '');
  // Only what nobody typed in while it was sending is emptied.
  const send = (answers) => press(async () => { const was = snap(q.asked.map(k)); await api('question/answer', { id: q.id, answers, holds: !!typed(`q:${q.id}:holds`, false) }); if (!was.forget()) toast('Sent as it was when you pressed. If you meant to say more, press Undo.'); });
  const gather = () => Object.fromEntries(q.asked.map((a) => [a.id, mine(a)]));
  // One typed answer: Send is there from the first letter, without waiting for the page to be drawn again.
  const typedOne = one && !q.asked[0].multiSelect, sendOne = typedOne && !sending ? btn('Send', (e) => send(gather())(e), { main: true, f: `send${q.id}` }) : null;
  if (sendOne) sendOne.hidden = !String(mine(q.asked[0])).trim();
  return h('article.ask', { class: sending ? 'sending' : '' },
    h('header', null, h('i.sq.need'), h('span.grow', null, `${q.agent ?? 'An agent'} is waiting in `, h('button.plain', { onclick: () => openTask(ctx, q.machine, q.thread_id) }, q.title ?? 'a task')), h('small', null, ago(q.first_at))),
    q.asked.map((a) => h('div.one', null, h('h2', null, a.question), a.settled && h('p.known', null, h('b', null, 'You settled: '), a.settled, one && !a.multiSelect && !sending && [' ', btn('Answer with this', (e) => send({ [a.id]: a.settled })(e), { quiet: true, f: `known${q.id}` })]),
      a.options.length ? h('div.opts', { tabIndex: -1, role: 'group', 'aria-label': a.question }, a.options.map((o) => {
        const now = mine(a), on = a.multiSelect ? Array.isArray(now) && now.includes(o.label) : now === o.label;
        return h('button.opt', { disabled: sending, 'aria-pressed': one && !a.multiSelect ? null : String(on), 'data-f': `${k(a)}${o.label}`, onclick: (e) => {
          if (one && !a.multiSelect) return send({ [a.id]: o.label })(e);
          setTyped(k(a), a.multiSelect ? (on ? now.filter((x) => x !== o.label) : [...(Array.isArray(now) ? now : []), o.label]) : o.label);
          ctx.render();
        } }, h('b', null, o.label), o.description && h('small', null, o.description));
      })) : null,
      !a.multiSelect && h('input.free', { keep: k(a), value: String(mine(a)), disabled: sending, placeholder: a.options.length ? 'Or say it your way' : 'Your answer', 'aria-label': `Your own answer to: ${a.question}`, oninput: (e) => { if (sendOne) sendOne.hidden = !e.target.value.trim(); }, onkeydown: (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && one && e.target.value.trim()) send({ [a.id]: e.target.value })(e); } }))),
    q.note && h('p.note', null, q.note),
    sending ? h('footer', null, h('span.count', null, h('i')), h('span.grow', null, 'Sending ', h('b', null, Object.values(q.answer ?? {}).flat().join(', '))), btn('Undo', press(() => api('question/undo', { id: q.id })), { f: `undo${q.id}` }))
      : h('footer', null, (!one || q.asked[0].multiSelect) && btn('Send answers', (e) => send(gather())(e), { main: true }), sendOne, h('label.toggle.holds', null, h('span', null, 'Holds from now on, for every agent here'), h('input', { type: 'checkbox', role: 'switch', checked: !!typed(`q:${q.id}:holds`, false), onchange: (e) => setTyped(`q:${q.id}:holds`, e.currentTarget.checked) }), h('i')), h('span.grow'), btn('Later today', press(() => api('question/later', { id: q.id, hours: 4 }), 'Back in four hours'), { quiet: true }), q.link && h('a.btn.quiet', { href: q.link }, 'Open in T3 Code', icon('out'))));
}

function starter(ctx) {
  return h('form.starter', { onsubmit: (e) => { e.preventDefault(); const v = typed('start', '').trim(); if (v) startDialog(ctx, v); } },
    h('input', { keep: 'start', placeholder: 'Start something new', 'aria-label': 'Start something new', autocomplete: 'off' }), h('button.btn', { type: 'submit' }, 'Start'));
}
const WORDS = ['st:text', 'st:from'];
export function startDialog(ctx, text = '') {
  const m = ctx.S.data.make, ps = m?.projects ?? [];
  if (!m?.machines.length) return toast('Connect T3 Code first.', true);
  // What was typed in this dialog comes back when it opens again for the same request. A new request from the box starts afresh, and what was typed for another one and never sent is put aside, not written over.
  const lies = typed('st:text', '').trim();
  if (typed('st:from', null) !== text) { if (lies && lies !== typed('st:from', '').trim() && lies !== text.trim()) setAside('start', WORDS); setTyped('st:from', text); setTyped('st:text', text); } else start('st:text', text);
  const label = (id) => m.machines.find((x) => x.id === id)?.label ?? '';
  open((close) => {
    const body = h('div.pad'), agents = {}, known = {};
    /** What goes along without being typed: the owner need not repeat a rule, and sees when there is none. */
    const goesAlong = () => { const p = at(); if (!p || !(m.memory ?? []).some((x) => x.on)) return null; const k = known[p.key]; if (k === undefined) { known[p.key] = null; api(`knows?project=${encodeURIComponent(p.key)}`).then((r) => { known[p.key] = r; draw(); }).catch(() => undefined); } return k && h('p.muted', null, k.rules + k.decisions ? `It starts with ${[k.rules && plural(k.rules, 'rule'), k.decisions && plural(k.decisions, 'decision')].filter(Boolean).join(' and ')} you settled.` : 'Nothing is settled for this project yet, so it starts with your words alone.'); };
    const at = () => (lost('st:where', ps) ? null : chosen('st:where', ps)), machine = () => at()?.machine ?? m.machines[0].id;
    const learn = async () => { const id = machine(); if (!agents[id]) agents[id] = await api(`agents?machine=${encodeURIComponent(id)}`).catch(() => []); draw(); };
    const draw = () => paint(body, h('h2', null, 'Start a task'), aside('start', WORDS, ['st:text'], draw),
      h('textarea', { keep: 'st:text', rows: 5, 'aria-label': 'What should happen' }),
      h('div.two', null,
        field('Where', places('st:where', ps, { change: () => void learn(), name: (p) => `${p.title}${m.machines.length > 1 ? `, on ${label(p.machine)}` : ''}`, none: 'No project, just a question' })),
        field('Who', h('select', { keep: 'st:who', value: '' }, h('option', { value: '' }, 'T3 Code’s usual agent'), (agents[machine()] ?? []).flatMap((a) => a.models.slice(0, 8).map((x) => h('option', { value: `${a.agent}|${x}` }, `${a.name}, ${x}`)))))),
      at() && h('label.tick', null, h('input', { type: 'checkbox', keep: 'st:copy', checked: typed('st:copy', false) }), 'In its own copy of the project, so nothing you have open changes'),
      goesAlong(),
      field('How freely', h('select', { keep: 'st:mode', value: ctx.S.me?.settings?.startMode ?? 'approval-required', onchange: draw }, [['approval-required', 'Asks you before each change and each command'], ['auto-accept-edits', 'Changes files, asks before commands'], ['auto', 'Works on its own. T3 Code stops what looks risky']].map(([v, n]) => h('option', { value: v }, n))),
        typed('st:mode', ctx.S.me?.settings?.startMode ?? 'approval-required') === 'approval-required' ? 'Most tasks then stop at you a few times, and each yes is given in T3 Code' : 'What you choose stays for the next task'),
      h('div.acts', null, btn('Start', press(async () => {
        const [agent, model] = typed('st:who', '').split('|'), p = chosen('st:where', ps);
        const was = snap(['st:text', 'start']);
        const r = await api('task/start', { machine: machine(), t3Project: p?.id ?? '', message: typed('st:text'), agent, model, worktree: !!p && typed('st:copy', false) === true, mode: typed('st:mode', ctx.S.me?.settings?.startMode ?? 'approval-required') });
        // Typed on while it was starting: this stays open with those words, for a press of their own. They belong to no request any more, so the next one puts them aside.
        if (!was.forget()) {
          setTyped('st:from', '');
          forget('start');
          toast('Started. What you typed since then is still here.');
          return void (await ctx.load('make'));
        }
        forget('st:from');
        close();
        await ctx.load('make');
        void openTask(ctx, r.machine, r.thread_id);
      }), { main: true }), btn('Discard', () => { forget('st:text', 'st:from', 'start'); close(); }, { quiet: true })));

    onHeld(body, draw);
    draw();
    void learn();
    return body;
  }, { label: 'Start a task' });
}

/** What was read of the last tasks, for as long as this page lives. An opened task shows it at once, and only what is new is sent. */
const talks = new Map();
addEventListener('unpaired', () => talks.clear());
/** One task: what was said, and a line to say more. */
const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
/** Finished work goes to an agent of another maker, with what was asked and what the first one said. The owner sees the order before it starts. */
async function haveChecked(ctx, t, lines) {
  const m = ctx.S.data.make, asked = lines.find((l) => l.who === 'you'), says = lines.findLast((l) => l.who === 'agent'), p = m.projects.find((x) => x.machine === t.machine && x.key === t.project);
  const all = await api(`agents?machine=${encodeURIComponent(t.machine)}`).catch(() => []), other = all.find((a) => a.name !== t.agent) ?? all[0];
  const text = `Another agent finished this piece of work. Check it, and change nothing.\n\nWhat was asked:\n${cut(asked?.own ?? asked?.text ?? t.title, 3000)}\n\nWhat it says it did:\n${cut(says?.text ?? 'Nothing.', 3000)}\n\nLook at what really changed, run it and its tests, and try to show that it is wrong. Answer with one of these first: Works. Does not work. Could not tell. Then, in at most five lines, what you ran and what you saw. Then what was asked for and is missing, and which of the owner's settled rules it broke, if any.`;
  if (p) setTyped('st:where', pid(p));
  if (other) setTyped('st:who', `${other.agent}|${other.models[0]}`);
  startDialog(ctx, text);
}
/** Which of the owner's decisions a task had, for the moment one wonders why it did something. What changed since then stands first. */
function had(x) {
  const old = x.later.filter((f) => f.then), rest = x.later.filter((f) => !f.then), n = x.start + rest.length + old.length;
  if (!n) return null;
  return h('details.had', { 'data-f': 'had' }, h('summary', null, old.length ? `${plural(old.length, 'thing')} it was told ${old.length === 1 ? 'has' : 'have'} changed since` : `It had ${plural(x.start + rest.length, 'thing')} you settled`),
    h('ul.rows', null, old.map((f) => h('li.said', null, h('span.grow', null, h('b', null, f.statement), h('small', null, `Now: ${f.then}`)))), rest.map((f) => h('li.said', null, h('span.grow', null, f.statement, h('small', null, `It looked this up ${ago(f.at)}`))))),
    x.start > 0 && h('p.muted', null, `${plural(x.start, 'rule or decision', 'rules and decisions')} went along when it started.`));
}
export async function openTask(ctx, machine, thread) {
  const key = `say:${thread}`;
  // lines: what T3 Code has, in order of position. pending: what the owner sent that it has not shown yet.
  const id = `machine=${encodeURIComponent(machine)}&thread=${encodeURIComponent(thread)}`;
  let { lines, mark } = talks.get(id) ?? { lines: null, mark: '' }, error = null, stop = false, pending = [], heard = null, drawn = '';
  const body = h('div.task'), d = open(() => body, { side: true, label: 'Task', onclose: () => { stop = true; } });
  const find = () => ctx.S.data.make?.tasks.find((t) => t.machine === machine && t.thread_id === thread);
  const asked = () => ctx.S.data.make?.questions.find((x) => x.thread_id === thread);
  /** What it shows of the task itself. While that and the words stay the same nothing is drawn again, so what somebody marks to copy stays marked. */
  const shows = () => { const t = find(); return JSON.stringify([t && [t.title, t.agent, t.status, t.link, t.asks, t.tried], asked(), heard]); };
  const draw = () => {
    drawn = shows();
    const t = find(), q = asked(), moving = t && MOVING.includes(t.status);
    paint(body, h('header', null, h('span.grow', null, h('h2', null, t?.title ?? 'Task'), h('small', null, t ? `${t.agent ?? 'Agent'}, ${STATUS[t.status] ?? t.status}` : '')), t?.link && h('a.btn', { href: t.link }, 'Open in T3 Code', icon('out')), h('button.icon', { 'aria-label': 'Close', onclick: d.close }, icon('close'))),
      h('div.talk', { 'data-scroll': 'talk', tabIndex: 0 }, error ? h('p.badtext', null, error) : !lines ? h('p.muted', null, 'Loading') : lines.length + pending.length ? [...lines, ...pending].map((l) => said(l, t)) : h('p.muted', null, 'Nothing said yet.'), moving && h('div.typing', null, h('i'), h('i'), h('i'))),
      q && question(ctx, q),
      // Its last words are a question. Finished for T3 Code, standing still for the owner.
      t?.yes && !moving && lines && h('div.acts.checkit', null, h('span.grow', null, cut(t.asks, 160)), btn('Yes, go ahead', press(async () => { await api('task/say', { machine, thread, text: 'Yes, go ahead.' }); pending = [...pending, { who: 'you', text: 'Yes, go ahead.', after: Math.max(0, ...lines.map((l) => l.position ?? 0)) }]; await ctx.load('make'); await read(); }), { main: true, f: 'yesgo' })),
      heard?.later && had(heard),
      t?.tried && !moving && lines && h('div.acts.checkit', null, tried(t), btn('Have it checked', press(() => haveChecked(ctx, t, lines)), { icon: 'search', f: 'checkit' })),
      h('form.sayit', { onsubmit: press(async () => {
        const v = typed(key, '').trim();
        if (!v) return;
        const was = snap([key]), after = Math.max(0, ...(lines ?? []).map((l) => l.position ?? 0));
        await api('task/say', { machine, thread, text: v });
        was.forget();
        pending = [...pending, { who: 'you', text: v, after }];
        draw();
        bottom();
        await read();
      }) },
        h('textarea', { keep: key, rows: 2, placeholder: 'Say something to this agent', 'aria-label': 'Say something to this agent', onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); e.currentTarget.form.requestSubmit(); } } }), h('button.btn.main', { type: 'submit' }, 'Send'), moving && btn('Stop', press(() => api('task/stop', { machine, thread }), 'Stopping'), {})));
  };
  const bottom = () => { const e = body.querySelector('.talk'); if (e) e.scrollTop = e.scrollHeight; };
  // What T3 Code has decides. A line the owner sent stays shown until T3 Code has it at a later position: joined by position, not by words alone.
  const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const read = async () => {
    try {
      const r = await api(`talk?${id}${mark ? `&was=${mark}` : ''}`), n = r.same ? lines : r.lines, was = JSON.stringify([lines, pending]), failed = error;
      pending = pending.filter((p) => !n.some((l) => l.who === 'you' && (l.position ?? 0) > p.after && [l.own, l.text].some((x) => flat(x) === flat(p.text))));
      lines = n;
      error = null;
      heard = await api(`heard?thread=${encodeURIComponent(thread)}`).catch(() => heard);
      if (!r.same) {
        mark = r.mark ?? '';
        talks.delete(id);
        talks.set(id, { lines, mark });
        if (talks.size > 20) talks.delete(talks.keys().next().value);
      }
      const news = JSON.stringify([lines, pending]) !== was;
      if (news || failed || shows() !== drawn) draw();
      if (news) bottom();
    } catch (e) {
      if (error !== e.message) { error = e.message; draw(); }
    }
  };
  onHeld(body, draw);
  draw();
  if (lines) bottom();
  await read();
  // By keyboard: a question waits, so the next Tab is its first answer. Not the answer itself: an Enter that is still held down must not choose for the owner.
  if (document.activeElement === d.el || document.activeElement === document.body) (body.querySelector('.ask .opts') ?? body.querySelector('.ask .free'))?.focus({ preventScroll: true });
  // While it moves it is read every few seconds; once it stopped, once more whenever its state or time changes.
  const state = (t) => (t ? `${t.status}|${t.updated_at}|${t.waiting}` : '');
  let seen = state(find());
  while (!stop) {
    await new Promise((r) => setTimeout(r, 4000));
    if (stop || document.hidden) continue;
    const t = find(), now = state(t);
    if (!t || MOVING.includes(t.status) || t.waiting || now !== seen) {
      seen = now;
      await read();
    }
    if (shows() !== drawn) draw();
  }
}
/**
 * One message. Under "You" stand only the owner's own words. What the Square put with them (a quote, an order, what
 * TensorBank knows) is folded apart and named. A message with no words of the owner says so.
 */
function said(l, t) {
  if (l.who !== 'you') return h('div.line', { class: l.who }, h('small', null, l.who === 'agent' ? t?.agent ?? 'Agent' : 'Automatic'), prose(l.text));
  if (l.own === undefined || l.own === null) return h('div.line', { class: 'you' }, h('small', null, 'You'), prose(l.text));
  const whole = String(l.text).trim(), own = String(l.own).trim(), at = own ? whole.indexOf(own) : -1;
  const rest = (at >= 0 ? whole.slice(0, at) + whole.slice(at + own.length) : whole).trim();
  const added = rest && h('details', null, h('summary', null, l.from ? `Added by the Square: ${l.from}` : 'Added by the Square'), prose(rest));
  return own ? h('div.line', { class: 'you' }, h('small', null, 'You'), prose(own), added) : h('div.line', { class: 'app' }, h('small', null, 'Sent by the Square'), h('p.muted', null, 'No words of yours in this message.'), added);
}
/** Plain paragraphs, lists and code. No links or pictures from an agent are made live. */
export function prose(text) {
  const out = [];
  for (const [i, part] of String(text).split(/```[^\n]*\n?/).entries()) {
    if (i % 2) { out.push(h('pre', null, part.replace(/\n$/, ''))); continue; }
    for (const p of part.split(/\n{2,}/)) if (p.trim()) out.push(h('p', null, p.trim().split('\n').flatMap((l, n) => [n ? h('br') : null, ...l.replace(/^#{1,4}\s+/, '').split(/(\*\*[^*]+\*\*|`[^`]+`)/).map((s) => (s.startsWith('**') && s.length > 4 ? h('b', null, s.slice(2, -2)) : s.startsWith('`') && s.length > 2 ? h('code', null, s.slice(1, -1)) : s))])));
  }
  return h('div.prose', null, out);
}

function leftovers(ctx, l) {
  const s = ctx.S.me.settings, wk = l.now[0], past = [...l.past].reverse();
  return h('section.card', null, h('header', null, h('h3', null, 'Leftovers'), chip(s.leftovers ? 'On' : 'Off', s.leftovers ? 'ok' : '')),
    h('p', null, 'Part of a weekly plan you already paid for usually expires. Leave a wish, and an agent uses the last of it.'),
    wk ? h('div.meter', null, h('div', null, h('b', null, `${wk.left}% left`), ` on ${wk.plan}, resets ${ago(wk.resets_at)}`), h('div.bar', null, h('i', { vars: { width: `${100 - wk.left}%` } })), h('small', null, `${wk.source}, read ${ago(wk.at)}`)) : h('p.muted', null, 'No plan has been read yet. Codex on this machine is read once this is on or a wish waits. For another plan, type what its app says.'),
    past.length ? h('div.weeks', { role: 'img', 'aria-label': `Left over in past weeks: ${past.map((p) => `${p.left}%`).join(', ')}` }, past.map((p) => h('span', null, h('i', { vars: { height: `${Math.max(3, p.left * 0.5)}px` } }), h('small', null, `${p.left}%`)))) : null,
    past.length ? h('small.muted', null, `Left unused in ${past.length === 1 ? 'the last week' : `the last ${past.length} weeks`} that were read`) : null,
    wishCount(l),
    l.wishes.length ? h('ul.wishes', null, (allWishes ? l.wishes : shownWishes(l.wishes)).map((w) => h('li', null, h('i.sq', { class: w.status === 'running' ? 'run' : w.status === 'done' ? 'done' : w.status === 'failed' ? 'off' : '' }), h('span.grow', null, w.text, w.result?.error && h('small', null, w.result.error)), w.result?.text ? btn('Read', () => open((close) => h('div.pad', null, h('h2', null, w.result.title), prose(w.result.text), h('div.acts', null, btn('Close', close))), { label: w.result.title }), { f: `r${w.id}` }) : null, w.status !== 'running' && h('button.icon', { 'aria-label': `Remove: ${w.text}`, onclick: press(() => api('wish/drop', { id: w.id })) }, icon('close'))))) : null,
    !allWishes && shownWishes(l.wishes).length < l.wishes.length && btn(`Show ${plural(l.wishes.length - shownWishes(l.wishes).length, 'more wish', 'more wishes')}`, () => { allWishes = true; ctx.render(); }, { quiet: true, f: 'wishes' }),
    (l.wishesTotal ?? l.wishes.length) > l.wishes.length && h('small.muted', null, `${plural((l.wishesTotal ?? l.wishes.length) - l.wishes.length, 'older finished wish', 'older finished wishes')} not shown.`),
    h('form.inline', { onsubmit: press(async () => { const was = snap(['wish']); await api('wish/add', { text: typed('wish') }); was.forget(); await ctx.load('make'); }) }, h('input', { keep: 'wish', placeholder: 'Something you would like, but never get to', 'aria-label': 'A wish' }), h('button.btn', { type: 'submit' }, 'Add')),
    h('footer', null, h('small.grow', null, l.next), btn('Type a number', () => typePlan(ctx), { quiet: true }), btn(s.leftovers ? 'Switch off' : 'Switch on', press(async () => { ctx.S.me.settings = await api('settings/set', { patch: { leftovers: !s.leftovers } }); await ctx.load('make'); }), { f: 'lo' })));
}
/** Every waiting and running wish is always on screen. Finished ones after the first few wait behind Show more. */
const shownWishes = (ws) => { let done = 0; return ws.filter((w) => w.status === 'waiting' || w.status === 'running' || ++done <= 3); };
const wishCount = (l) => {
  const waiting = l.wishes.filter((w) => w.status === 'waiting').length, running = l.wishes.filter((w) => w.status === 'running').length;
  return (waiting || running) ? h('p', null, h('b', null, [waiting && plural(waiting, 'wish', 'wishes') + ' waiting', running && `${word(running)} running`].filter(Boolean).join(', ')), '. Each one can be removed until it starts.') : null;
};
async function typePlan(ctx) {
  // Only agents T3 Code really has, so a wish can never run on another plan than the one that is about to expire.
  const id = ctx.S.data.make.machines.find((m) => !trouble(m))?.id, have = id ? await api(`agents?machine=${encodeURIComponent(id)}`).catch(() => []) : [];
  if (!have.length) return toast('T3 Code is not answering, so its plans are not known. Try again when it is back.', true);
  if (!have.some((a) => a.name === typed('pl:n'))) setTyped('pl:n', have[0].name);
  open((close) => h('form.pad', { onsubmit: press(async () => { const was = snap(['pl:u', 'pl:h']); await api('plan/type', { plan: typed('pl:n'), used: typed('pl:u'), hoursLeft: typed('pl:h') }); if (was.forget()) close(); else toast('Saved. You changed it since, so it stays open.'); await ctx.load('make'); }) }, h('h2', null, 'What your plan says now'), h('p.muted', null, 'Look it up in the app you pay for. It counts for six hours, so do this when a plan is close to its reset.'),
    field('The plan behind', h('select', { keep: 'pl:n' }, have.map((a) => h('option', { value: a.name }, a.name)))), h('div.two', null, field('Used this week, in percent', h('input', { keep: 'pl:u', type: 'number', min: 0, max: 100, required: true })), field('Hours until it resets', h('input', { keep: 'pl:h', type: 'number', min: 1, max: 168, required: true }))), h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Save'), btn('Discard', () => { forget('pl:u', 'pl:h'); close(); }, { quiet: true }))), { label: 'Type a plan reading' });
}
export { plural };
