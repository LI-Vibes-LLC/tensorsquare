// Settings: one page, plain switches. Everything that spends an agent's time or lets something in starts off.
import { save } from './share.js';
import { ago, api, btn, chip, copy, day, field, forget, h, icon, open, paint, press, snap, start, T3, toast, toggle, typed } from './ui.js';
import { DEMO, trouble } from './make.js';
import { keyCard } from './loop.js';
import { siteCard } from './site.js';
import { reportDialog } from './report.js';
import { updatesCard } from './updates.js';
import { agentsCard } from './agents.js';

let agents = null; // what T3 Code can run, asked once
/** What the one line did on a computer goes again by this, there. */
const OUT = 'node ~/.tensorbank/tensorbank.mjs --remove';
const bad = {}; // what was not saved, and why, by setting
/** Whole numbers only, inside the range. The words say what is allowed; the saved value stays. */
export function wholeNumber(raw, min, max) {
  const v = Number(String(raw).trim());
  if (String(raw).trim() !== '' && Number.isInteger(v) && (min === undefined || v >= min) && (max === undefined || v <= max)) return { ok: true, v };
  return { ok: false, why: `Not saved. Use a whole number ${max === undefined ? `, ${min ?? 0} or more` : `from ${min ?? 0} to ${max}`}.`.replace(' ,', ',') };
}
export function settingsView(ctx) {
  // What the server says now, so a change made on another device shows here too.
  const d = ctx.S.data.settings, s = d?.settings ?? ctx.S.me.settings;
  if (!d) return h('p.muted', null, 'Loading');
  // A field shows what the owner typed until the server took exactly that. Untouched fields show what is saved now,
  // so a change made on another device shows here too.
  const set = (patch) => press(async () => { ctx.S.me.settings = await api('settings/set', { patch }); await ctx.load('settings', 'five'); }), flip = (k) => (v, el) => set({ [k]: v })({ currentTarget: el });
  const waiting = (k) => { const v = typed(`set:${k}`, null); return v !== null && String(v) !== String(s[k] ?? '') ? 'Not saved yet. Leave the box to save it.' : null; };
  const text = (k, label, o = {}) => field(label, h(o.rows ? 'textarea' : 'input', { value: s[k] ?? '', keep: `set:${k}`, rows: o.rows, type: o.type, min: o.min, max: o.max, placeholder: o.placeholder, step: o.type === 'number' ? 1 : undefined, inputMode: o.type === 'number' ? 'numeric' : undefined, onchange: (e) => {
    const raw = e.target.value;
    let v = raw;
    if (o.type === 'number') {
      const n = wholeNumber(raw, o.min, o.max);
      if (!n.ok) { bad[k] = n.why; ctx.render(); return; }
      v = n.v;
    }
    // Emptied only if nobody typed there since it went; a refusal keeps the words and says why.
    const was = snap([`set:${k}`]);
    void press(async () => {
      try {
        ctx.S.me.settings = await api('settings/set', { patch: { [k]: v } });
      } catch (x) {
        bad[k] = `Not saved. ${x.message}`;
        ctx.render();
        throw x;
      }
      delete bad[k];
      was.forget();
      await ctx.load('settings', 'five', 'blocks');
    }, 'Saved')({ currentTarget: e.target });
  } }), bad[k] ?? waiting(k) ?? o.hint);
  const pick = (label, value, options, change, hint) => field(label, h('select', { value, onchange: (e) => void set(change(e.target.value))({ currentTarget: e.target }) }, options.map(([v, n]) => h('option', { value: v }, n))), hint);
  const port = d.doors?.bot, reach = port != null && h('p.muted', null, `Your bot reaches this on port ${port} of this machine.`);
  const usual = s.helperAgent ? `${s.helperAgent}|${s.helperModel}` : '', at = d.machines.find((m) => !trouble(m))?.id;
  if (at && !agents) { agents = []; void api(`agents?machine=${encodeURIComponent(at)}`).then((a) => { agents = Array.isArray(a) ? a : []; ctx.render(); }, () => { agents = null; }); }
  const helpers = (agents ?? []).flatMap((a) => a.models.slice(0, 8).map((x) => [`${a.agent}|${x}`, `${a.name}, ${x}`]));
  if (usual && !helpers.some(([v]) => v === usual)) helpers.push([usual, `${s.helperAgent}, ${s.helperModel}`]);
  // The dot on the gear leads here, so a version that is ready stands first.
  const fresh = d.updates.ready && !d.updates.ready.failed;
  return h('div.settings-page', null, h('header', null, h('button.icon', { 'aria-label': 'Back to the Square', onclick: () => ctx.go('make') }, icon('back')), h('h1', null, 'Settings')),
    fresh && updatesCard(ctx, d, set),
    h('section.card', null, h('h2', null, 'Your machines'), h('p.muted', null, 'T3 Code runs the agents. Machines linked inside T3 Code show up here by themselves.'),
      // Working only with a sign-in this Square holds. The demo connects to nothing.
      h('ul.rows', null, d.machines.map((m) => {
        const away = m.status === 'signin' || (m.status === 'ok' && m.signedIn !== true && !d.demo);
        const says = away ? 'Sign in again' : m.status === 'ok' ? `${m.via ? 'Linked. ' : ''}${m.expires_at ? `Asks you to connect again ${ago(m.expires_at)}` : 'Working'}` : m.last_error ?? 'Not reachable';
        return h('li.said', null, h('i.dot', { class: away || m.status !== 'ok' ? 'need' : 'ok' }), h('span.grow', null, h('b', null, m.label), h('small', null, says)), !d.demo && [away && m.base && btn('Connect again', () => connect(ctx, m.base), { main: true }), !m.via && btn('Disconnect', press(async () => { await api('t3/disconnect', { id: m.id }); await ctx.load('settings', 'make'); }), { quiet: true, f: m.id })]);
      })),
      (d.memory ?? []).map((x) => [x.lined ? h('p.muted', null, `Agents in ${x.label} have TensorBank, by the line you pasted there. To take it back, remove that connection below, and in a terminal there type `, OUT, '.') : toggle(`Agents in ${x.label} have TensorBank`, x.on, (v, el) => press(async () => { await api('t3/memory', { machine: x.machine, on: v }); await ctx.load('settings', 'make'); })({ currentTarget: el }), 'They read what you settled when they start, and can look the rest up'),
        x.on && !x.lined && x.codex && h('p.muted', null, 'Codex wants your yes first, once: in a terminal on that machine start ', h('code', null, 'codex'), ', type ', h('code', null, '/hooks'), ' and trust the two lines with tensorbank.mjs. Until then its agents are only told where your rules are.'),
        x.on && x.line?.length > 0 && h('p.muted', null, `Better on ${x.line.slice(0, 3).join(' and ')}: paste one line there, once, as the user under which T3 Code runs. This Square cannot reach the settings of Claude Code and Codex there, and the line can. Then lookups do not stop at you, and helpers and Codex hear your rules from the start. `, btn('One line', () => oneLine(ctx), { quiet: true, f: `ol${x.machine}` }), btn('It is done', press(async () => { await api('trouble/hide', { id: `line:${x.machine}` }); await ctx.load('settings'); }), { quiet: true, f: `old${x.machine}` })),
        x.on && x.without?.length > 0 && h('p.note', null, `Not in ${x.without.slice(0, 5).join(', ')}${x.without.length > 5 ? ` and ${x.without.length - 5} more` : ''}. That machine is linked in T3 Code with less than Full access, or cannot open the private address of this Square. One line pasted there does the same.`)]),
      d.more?.length > 0 && h('p.note', null, 'Claude Code on the machine of this Square may do more with TensorBank without asking than look things up: ', h('code', null, d.more.join(', ')), '. That stood in its settings before, so it stays. If you did not mean it, take it out of ', h('code', null, '~/.claude/settings.json'), '.'),
      d.demo ? h('p.muted', null, DEMO) : h('div.acts', null, btn('Connect T3 Code', () => connect(ctx), { icon: 'plus', main: !d.machines.length }))),
    h('section.card', null, h('h2', null, 'Agents and bots'), h('p.muted', null, 'Agents get TensorBank and can work the Square for you, as far as you let them. A bot can bring in replies and numbers. It cannot post, or settle a decision.'),
      h('ul.rows', null, d.connections.filter((c) => !c.revoked).map((c) => h('li.said', null, icon(c.kind === 'bot' ? 'bot' : 'link'), h('span.grow', null, h('b', null, c.name), h('small', null, `${c.kind === 'bot' ? 'Bot' : 'Agent'}. ${c.projects === 'all' ? 'Every project, one at a time' : `${c.projects.length} ${c.projects.length === 1 ? 'project' : 'projects'}`}. ${c.lastUsed ? `Used ${ago(c.lastUsed)}${c.old ? '. Its connector is older than this Square: make a new line there' : ''}` : 'Not used yet'}`)), btn('Remove', press(async () => { await api('connections/revoke', { id: c.id }); await ctx.load('settings'); }, 'It can no longer get in'), { quiet: true, f: c.id })))),
      d.connections.some((c) => !c.revoked && c.kind === 'bot') && reach, h('div.acts', null, btn('Add an agent', () => oneLine(ctx), { icon: 'plus' }), btn('Add a bot', () => connection(ctx, 'bot'), { icon: 'plus' })), toggle('Open the bot door', s.botDoor, flip('botDoor'), doorSays(s.botDoor, d.door, port)), s.botDoor && d.door?.error && h('div.acts', null, btn('Try again', set({ botDoor: true }), { f: 'door' }))),
    agentsCard(ctx, d),
    phoneCard(ctx, d),
    fold('What runs by itself', h('p.muted', null, `Each of these uses your own paid plans. ${ctx.S.data.make?.helpersToday ?? 0} helpers in the last day, of at most ${s.nightlyCap}.`),
      toggle('Drafts while you sleep', s.nights, flip('nights'), 'Two post drafts a night, and a Night Shift episode a week'), s.more !== false && toggle('Leftovers', s.leftovers, flip('leftovers'), 'Uses plan allowance that would expire, for wishes you wrote'), toggle('The Loop', s.loop, flip('loop'), 'Every night one agent looks for ideas and up to two are tried, before you are asked anything'), s.more !== false && toggle('The Stranger, every week', s.stranger, flip('stranger'), 'Visits your public page as someone who has never heard of you'),
      pick('Which agent does this work', usual, [['', 'T3 Code’s usual agent'], ...helpers], (v) => { const [helperAgent = '', helperModel = ''] = v.split('|'); return { helperAgent, helperModel }; }, 'Drafts, episodes, replies, the Loop and the Stranger. A wish runs on the plan that has some left'),
      h('div.two', null, text('nightHour', 'At what hour', { type: 'number', min: 0, max: 23 }), text('nightlyCap', 'Most helpers in a day', { type: 'number', min: 0, max: 20 }), text('leftoverReserve', 'Always leave this much of a plan, in percent', { type: 'number', min: 5, max: 90 }), text('leftoverHours', 'Use leftovers in the last hours before a reset', { type: 'number', min: 1, max: 72 }), text('timeZone', 'Time zone')), d.note && h('p.note', null, `${d.note.text} (${ago(d.note.at)})`)),
    keyCard(ctx),
    s.more !== false && siteCard(ctx),
    fold('Show or hide', toggle('Everything', s.more !== false, flip('more'), 'Also films, model tests, feedback, your website, people’s blocks, the Stranger, Leftovers and Beat the Market'), toggle('Five minutes a day', s.five, flip('five')), toggle('The Night Shift', s.night, flip('night')), toggle('The people in your Square', s.blocks, flip('blocks'))),
    fold('Your voice', text('ownerName', 'Your name'), text('voice', 'How you sound', { rows: 4, placeholder: 'Short. Dry. I never say “excited”. Paste two posts you like.' }), text('neverSay', 'Never say these', { placeholder: 'Client names, places, words you hate. Separate them with commas.', hint: 'A draft with one of these cannot be picked' })),
    s.more !== false && fold('Goals and your public page', h('div.two', null, text('followerGoal', 'Verified followers goal', { type: 'number', min: 0 }), text('homeViewGoal', 'Home views goal, in 90 days', { type: 'number', min: 0 })), text('strangerAddress', 'The page the Stranger visits', { placeholder: 'https://' }), text('strangerGoal', 'What a visitor should manage to do', { placeholder: 'Send a first invoice' }), h('div.two', null, text('blockTitle', 'Title of your blocks page', { placeholder: 'The people who shaped this' }), pick('Blocks for people', String(s.blockSize), [['100', '100'], ['225', '225'], ['400', '400']], (v) => ({ blockSize: v })))),
    !fresh && updatesCard(ctx, d, set),
    h('section.card', null, h('h2', null, 'This Square'), h('p', { class: d.addressIs === 'public' ? 'badtext' : '' }, addressSays(d)), h('p', null, d.backup ? `Last backup ${ago(d.backup)}, on the same disk as everything else.` : 'No backup yet.'),
      h('p', null, d.copied ? `The last copy you put somewhere else was made ${ago(d.copied)}. ` : 'If that disk dies, everything here is gone. ', d.keyKept ? 'It opens only with your key, and you said that the key is put away.' : 'A copy opens only with your key, so keep the key somewhere else than the copy: in a password manager, for example.'),
      h('div.acts', null, btn('Save a copy on this device', press(async () => { const c = await api('copy/make', {}), a = h('a', { href: `/copy?file=${encodeURIComponent(c.file)}`, download: '' }); document.body.append(a); a.click(); a.remove(); isThere(ctx, 'Your copy is on its way', [h('p', null, `Your browser saves it with your downloads. It holds everything up to ${new Date(c.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} today, and can take a while with many recordings.`), h('p', null, 'Keep it on another disk than your Square, and the key somewhere else again. Is it there, all of it?')], { file: c.file }); }), { main: !d.copied, f: 'copy' }), btn('Copy the key', press(async () => {
        const k = await api('copy/key', {}), took = await (async () => { await navigator.clipboard.writeText(k.key); return true; })().catch(() => false);
        isThere(ctx, 'The key of your backups', took ? h('p', null, 'It is on your clipboard. Paste it into your password manager now and save it there. Is it there?') : [h('p', null, 'Your browser did not allow copying. Select the key, copy it, and save it in your password manager:'), h('pre.token', null, k.key)], { seen: k.seen });
      }), { main: !!d.copied && !d.keyKept, f: 'copykey' })), h('p', null, 'Something does not work? ', btn('Report a problem', press(() => reportDialog(ctx)), { quiet: true, f: 'report' })), h('h3', null, 'Browsers that can open it'), h('ul.rows', null, d.sessions.map((x) => h('li.said', null, h('span.grow', null, h('b', null, x.name), h('small', null, `Since ${day(x.created_at)}, used ${ago(x.last_at)}`)), btn('Sign out', press(async () => { await api('sessions/end', { id: x.id }); if (!(await api('me')).paired) return void window.dispatchEvent(new Event('unpaired')); await ctx.load('settings'); }), { quiet: true, f: x.id })))), h('p.muted', null, 'To add one, type ', h('code', null, 'tensorsquare pair'), ' on this machine.')));
}
/** Only the owner knows where something lies that left this browser. So it counts when they say so, and not when a button was pressed. */
function isThere(ctx, title, words, what) {
  open((close) => h('div.pad', null, h('h2', null, title), words, h('div.acts', null, btn('Yes, it is saved there', press(async () => { await api('copy/key', what); close(); await ctx.load('settings', 'make'); }), { main: true, f: 'isthere' }), btn('Not now', close, { quiet: true }))), { label: title });
}
/** The address, and what was seen of it a moment ago (src/t3look.ts). What nobody could check is not called private. */
export function addressSays(d) {
  if (!d.address) return 'Open on this computer only.';
  return `Your address: ${d.address}. ${{ private: 'Only devices in your Tailscale network reach it.', public: 'Everybody on the internet can reach its sign-in page, because Tailscale Funnel is on for it. “tensorsquare setup” on that machine names the line that changes it.', unchecked: 'Nobody on that machine can check whether it leads there, or who reaches it.', off: 'It does not lead to your Square now. “tensorsquare setup” on that machine says why.', taken: 'It leads to another program now. “tensorsquare setup” on that machine says what to do.' }[d.addressIs] ?? ''}`.trim();
}
/** What the bot door is really doing, beside what the owner asked for. */
export function doorSays(wanted, door, port) {
  if (!wanted) return door?.on ? 'Closing it' : 'It is closed, and nothing listens there';
  if (door?.error) return `It could not open: ${door.error}`;
  if (door?.on) return `It is open${port != null ? ` on port ${port} of this machine` : ''}. Only bots you added get in, and only from the public address you made for it`;
  return 'Opening it';
}
function connect(ctx, base) {
  const key = base ? `t3addr:${base}` : 't3addr';
  start(key, base ?? T3.at);
  open((close) => h('form.pad', { onsubmit: press(async () => { const r = await api('t3/connect', { address: typed(key) }); location.href = r.url; }) }, h('h2', null, 'Connect T3 Code'), h('p', null, 'You are sent to T3 Code to approve it, then straight back here. Choose the level your own tasks use there. With less, you can see them here but not answer them.'), field('Its address', h('input', { keep: key, required: true, placeholder: T3.like }), T3.hint), h('div.acts', null, h('button.btn.main', { type: 'submit' }, 'Go to T3 Code'), btn('Discard', () => { forget(key); close(); }, { quiet: true }))), { label: 'Connect T3 Code' });
}
let pushOn = null;
/** The switch for this very device. A browser that cannot do it says what is missing. */
function phoneCard(ctx, d) {
  if (ctx.S.demo) return null;
  const can = 'serviceWorker' in navigator && 'PushManager' in window && window.isSecureContext, iphone = /iPhone|iPad/.test(navigator.userAgent) && !matchMedia('(display-mode: standalone)').matches;
  if (pushOn === null && can) { pushOn = false; api('pushkey').then((r) => { pushOn = r.on; ctx.render(); }).catch(() => undefined); }
  return fold('Tell this device when an agent waits', can && !iphone ? toggle('Notices on this device', pushOn === true, (v, el) => press(async () => { await (v ? pushStart() : pushStop()); pushOn = v; ctx.render(); })({ currentTarget: el }), 'When an agent has waited a minute and nobody is looking here. An empty ping goes through the maker of this browser. What it is about comes from your Square')
    : h('p.muted', null, iphone ? 'On an iPhone, first put the Square on the home screen (Share, Add to Home Screen) and open it from there.' : 'This browser cannot do it here. It needs the private https address.'));
}
async function pushStart() {
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('This browser does not let the Square show notices. Allow it in the settings of the browser.');
  const { key } = await api('pushkey'), reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api('push/on', { endpoint: sub.endpoint });
}
async function pushStop() {
  await api('push/off', {});
  const reg = await navigator.serviceWorker?.getRegistration('/');
  await (await reg?.pushManager.getSubscription())?.unsubscribe();
}
/** What one sets once stays folded: its name says what is in it. Open ones stay open. */
const fold = (title, ...rest) => h('details.card.fold', { 'data-f': `set:${title}` }, h('summary', null, h('h2', null, title)), ...rest);
/** The short way for Claude Code, Codex, Gemini CLI and OpenCode: one line, pasted where they run. No file to copy and no key to handle. */
export function oneLine(ctx) {
  let made = null, allow = true;
  start('ol:n', 'This computer');
  open((close) => {
    const win = /Win/.test(navigator.platform), body = h('div.pad'), draw = () => paint(body, h('h2', null, 'Add an agent'),
      !made ? [h('p', null, 'You get one line. Paste it into a terminal on the computer where your agents run: Claude Code, Codex, Gemini CLI or OpenCode. It needs Node there.'), field('What is that computer called?', h('input', { keep: 'ol:n', maxLength: 80, required: true })),
        toggle('Claude Code may look things up without asking', allow, (v) => { allow = v; }, 'Adds this to its settings on that computer and keeps a copy of how they were'),
        h('div.acts', null, btn('Make the line', press(async () => { const was = snap(['ol:n']); made = await api('connections/line', { name: typed('ol:n'), allow }); was.forget(); draw(); }), { main: true }), btn('By hand instead', () => { close(); connection(ctx, 'agent'); }, { quiet: true }), btn('Close', close, { quiet: true }))]
      : [h('p', null, 'Paste this there. It works once, for ten minutes.'), made.renews && h('p.note', null, `There is one of that name already. This gives it a new key, for ${made.renews === 'all' ? 'every project' : made.renews.length === 1 ? 'the one project it has' : `the ${made.renews.length} projects it has`}, and what you set for it stays. The old key stops when the new one is used for the first time. Is this another computer? Then make a line with another name.`), h('pre.told', null, win ? made.windows : made.unix), h('div.acts', null, btn('Copy it', () => copy(win ? made.windows : made.unix, 'Copied. Paste it into a terminal there'), { icon: 'copy', main: true }), btn(win ? 'For a Mac or Linux' : 'For Windows', () => copy(win ? made.unix : made.windows, 'Copied the other one'), { quiet: true }), btn('Close', () => { close(); void ctx.load('settings', 'make'); }, { quiet: true })), h('p.muted', null, 'It says what it did, and whether TensorBank answers from there. To take all of it out again there: ', OUT, '.')]);
    draw();
    return body;
  }, { label: 'Add an agent' });
}
function connection(ctx, kind) {
  const ps = (ctx.S.data.bank?.projects ?? []).filter((p) => p.key !== 'only-me'), picked = new Set(kind === 'bot' ? [] : ps.map((p) => p.key));
  let all = kind === 'agent';
  const nameKey = `cn:${kind}:n`;
  start(nameKey, kind === 'bot' ? 'My bot' : 'My agent');
  open((close) => {
    const body = h('div.pad'), draw = () => paint(body, h('h2', null, kind === 'bot' ? 'Add a bot' : 'Add an agent'), h('p.muted', null, kind === 'bot' ? 'It can read the projects you tick and save notes there. It cannot settle or forget anything.' : 'For Claude Code, Codex, or the ChatGPT and Claude desktop apps.'), field('Name', h('input', { keep: nameKey, required: true, maxLength: 80 })),
      kind === 'agent' && toggle('Every project, one at a time', all, (v) => { all = v; draw(); }), !all && h('div.ticks', null, ps.map((p) => h('label.tick', null, h('input', { type: 'checkbox', checked: picked.has(p.key), onchange: (e) => (e.target.checked ? picked.add(p.key) : picked.delete(p.key)) }), p.name))),
      h('div.acts', null, btn('Make it', press(async () => { const was = snap([nameKey]); const r = await api('connections/add', { name: typed(nameKey), kind, projects: all ? 'all' : [...picked] }); was.forget(); close(); show(ctx, kind, r.token); await ctx.load('settings'); }), { main: true }), btn('Discard', () => { forget(nameKey); close(); }, { quiet: true })));
    draw();
    return body;
  }, { label: 'Add a connection' });
}
function show(ctx, kind, token) {
  const win = /Win/.test(navigator.platform), file = win ? 'C:\\Users\\<you>\\.tensorbank\\tensorbank.mjs' : '~/.tensorbank/tensorbank.mjs';
  const line = (app) => `${app === 'codex' ? 'codex mcp add tensorbank' : 'claude mcp add tensorbank --scope user'} -- node ${file}`, json = JSON.stringify({ mcpServers: { tensorbank: { command: 'node', args: [file.replace('~', '/home/<you>')] } } }, null, 2);
  const code = (text, f) => [h('pre', null, text), btn('Copy it', () => copy(text), { icon: 'copy', f })];
  open((close) => h('div.pad', null, h('h2', null, kind === 'bot' ? 'Copy this now' : 'Connect it'), h('p', null, 'The token is shown once. Treat it like a password.'),
    kind === 'bot' ? [h('pre.token', null, token), btn('Copy the token', () => copy(token, 'Copied. Paste it straight where it belongs.'), { icon: 'copy', main: true }), h('p', null, 'Your bot needs two things: the address of the bot door, and this token as its bearer token. The guide “Give your bot a door” shows how to make the address.'), ctx.S.data.settings?.doors?.bot != null && h('p', null, `Your bot reaches this on port ${ctx.S.data.settings.doors.bot} of this machine.`)]
      : [h('ol.steps.small', null,
        h('li', null, h('b', null, 'Save these two files'), h('p', null, 'Put both in a folder called ', h('code', null, '.tensorbank'), ' in your home folder.'), h('div.acts', null, h('a.btn', { href: '/tensorbank.mjs', download: 'tensorbank.mjs' }, icon('down'), 'tensorbank.mjs'), btn('connector.json', () => save(new Blob([`${JSON.stringify({ address: location.origin, token }, null, 2)}\n`], { type: 'application/json' }), 'connector.json'), { icon: 'down', main: true }))),
        h('li', null, h('b', null, 'Tell your app'), h('p', null, 'Claude Code'), code(line('claude'), 'l1'), h('p', null, 'Codex and the ChatGPT desktop app'), code(line('codex'), 'l2'), h('p', null, 'Claude desktop app, in its config file'), code(json, 'l3')))],
    h('div.acts', null, btn('I have it', close))), { label: 'Connect it' });
}
export { chip, toast };
