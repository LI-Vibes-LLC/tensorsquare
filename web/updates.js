// New versions: what is new, one press to install it, the way back to an older one, and the wait while the app is away for a moment.
import { ago, api, btn, day, field, h, icon, open, press, toast } from './ui.js';

const nap = (ms) => new Promise((r) => setTimeout(r, ms));
let away = false;
/** What is happening to a new version, in words. One this screen does not know yet is shown as it is called, never as nothing. */
const STEP = { asked: 'It was asked for.', getting: 'It is being fetched and checked.', installing: 'It is tried on a copy of your data. Then a backup, and the new version starts.', back: 'It is tried on a copy of your data. Then a backup, and the older version starts.', waiting: 'It waits until no agent is at work, and goes on by itself.' };
const step = (d) => d.why ?? (d.back && d.step === 'installing' ? STEP.back : STEP[d.step]) ?? `${d.step}`;
let here = { key: null, list: [] }; // the versions that are kept here, asked for when Settings shows them
/** How the last change ended. Going back is written down as leaving the newer one. */
const ended = (l) => (l.back ? (l.ok === false ? `Going back to version ${l.to} did not work ${ago(l.at)}. ${l.why}` : l.ok ? `You went back from ${l.from} to ${l.to} ${ago(l.at)}.` : `You went back from ${l.to} to ${l.from} ${ago(l.at)}.`)
  : l.ok ? `Updated from ${l.from} to ${l.to} ${ago(l.at)}.` : l.ok === false ? `Version ${l.to} was not installed ${ago(l.at)}. ${l.why}` : `Version ${l.to}, ${ago(l.at)}: ${l.why}`);
/** Standing by is no reason to cover the page. */
const idle = (d) => d.step === 'waiting';
/** The card in Settings. `set` saves one setting. */
export function updatesCard(ctx, d, set) {
  const u = d.updates, r = u.ready, l = u.last;
  // Another window, or the night, may have started it.
  if (u.doing && !away && !idle(u.doing)) void wait(ctx, u.doing.to, u.doing.back);
  const key = `${u.version} ${l?.at ?? ''}`;
  if (u.can && here.key !== key) { here = { key, list: [] }; api('updates').then((x) => { if (x?.versions?.length > 1) { here.list = x.versions; ctx.render(); } }, () => { here.key = null; }); }
  // What went wrong with this very version. The last one that was tried may be another.
  const mine = !!l && !!r && l.to === r.version, why = r?.why ?? (mine ? l.why : null), at = r?.tried ?? (mine ? l.at : null);
  return h('section.card', null, h('h2', null, 'New versions'),
    u.doing && h('p', { role: 'status' }, h('b', null, `${u.doing.back ? 'Back to version' : 'Version'} ${u.doing.to}. `), step(u.doing)),
    r ? [h('p', null, h('b', null, `Version ${r.version} is ready. `), h('span.muted', null, `Made ${day(r.at)}. You have ${u.version}.`)), notes(r),
      r.failed && (r.back ? h('p.muted', null, `You went back from it${at ? ` ${ago(at)}` : ''}. It is not installed by itself again.`) : h('p.badtext', null, at ? `It was tried ${ago(at)} and undone. ` : 'It is not installed by itself again. ', why)),
      typeof r.held === 'string' && h('p.muted', null, r.held),
      !r.failed && !u.doing && u.how === 'tell' && h('p.muted', null, u.quiet ? 'Your agents do not mention it. ' : 'One of your agents mentions it, once a day at most. ', btn(u.quiet ? 'Let them mention it' : 'Do not mention it', press(async () => { await api('updates/quiet', { version: r.version, on: u.quiet }); await ctx.load('settings'); }), { quiet: true, f: 'quietver' })),
      !u.doing && h('div.acts', null, btn(r.back ? 'Update again' : r.failed ? 'Try it again' : 'Update now', () => ask(ctx, r), { main: !r.failed, icon: 'down', f: 'update' }))]
      : h('p', null, `You have version ${u.version}. `, h('span.muted', null, d.demo ? 'The demo does not update.' : !u.can ? 'This copy runs from its source folder, so it does not update itself.' : u.looked ? `Nothing newer, looked ${ago(u.looked)}.` : u.how === 'off' ? 'It does not look for newer ones.' : 'It has not looked for newer ones yet.')),
    u.trouble && h('p.badtext', null, u.trouble),
    l && !(r?.failed && mine) && h('p.muted', null, ended(l)),
    u.can && [field('When there is a new one', h('select', { value: u.how, onchange: (e) => void set({ updates: e.target.value })({ currentTarget: e.target }) }, [['tell', 'Tell me, here and through an agent'], ['night', 'Install it at night'], ['off', 'Do not look']].map(([v, n]) => h('option', { value: v }, n))),
      'It looks once a day, at one public page on GitHub. Only versions signed by TensorSquare count.'),
    h('div.acts', null, btn('Look now', press(async () => { const v = await api('updates/look', {}); await ctx.load('settings'); toast(v.trouble ?? (v.ready ? `Version ${v.ready.version} is ready` : 'You have the newest version'), !!v.trouble); }), { f: 'look' }))],
    u.can && here.list.length > 1 && [h('h3', null, 'Versions on this machine'), h('ul.rows', null, here.list.map((v) => h('li.said', null, h('span.grow', null, h('b', null, v.version), h('small', null, v.now ? `In use${v.at ? ` since ${day(v.at)}` : ''}` : v.why ?? (v.at ? `You had it from ${day(v.at)} on` : 'You had it before')),
      v.notes.length > 0 && h('details', { 'data-f': `ver:${v.release}` }, h('summary', null, 'What was new in it'), h('ul.plain', null, v.notes.map((n) => h('li', null, n))))),
    !v.now && v.can && !u.doing && btn('Go back', press(async () => goBack(ctx, u, await api(`wayback?to=${encodeURIComponent(v.version)}`))), { quiet: true, f: `back:${v.release}` })))),
      h('p.muted', null, 'The last three that ran well are kept beside the one in use.')]);
}
/** What stays and what goes, read before the press. `again`: something was written since it was read, so this is another list. */
function goBack(ctx, u, w, again) {
  open((close) => h('div.pad', null, h('h2', null, `Go back to ${w.to}`), again && h('p.note', null, 'Something was written since you read this, so nothing was done. This is what would go now.'),
    !w.can ? [h('p', null, w.why), h('div.acts', null, btn('Close', close))] : [
      w.goes.length > 0 && [h('p', null, `Version ${w.to} has no place for this:`), h('ul.plain', null, w.goes.map((g) => h('li', null, g))), h('p', null, 'What goes is still in the backup that is made first, and that one is not cleared away. ', w.stays)],
      !w.goes.length && h('p', null, w.stays),
      h('p.muted', null, `It is tried on a copy of your data before anything is touched. TensorSquare is away for about half a minute, longer with a large memory. If version ${w.to} does not start, you get ${u.version} back. What was new since then is gone from the screens until you update again.`),
      h('div.acts', null, btn(`Go back to ${w.to}`, press(async () => {
        // The yes is to this very list. When it is another one by now, that one is shown.
        const r = await api('updates/back', { version: w.to, seen: w.seen }).catch(async (e) => { const now = e.status === 409 && (await api(`wayback?to=${encodeURIComponent(w.to)}`).catch(() => null)); if (now && now.seen !== w.seen) { close(); goBack(ctx, u, now, true); } throw e; });
        close();
        void wait(ctx, r.to, true);
      }), { main: true, f: 'goback' }), btn(`Stay on ${u.version}`, close, { quiet: true }))]), { label: 'Go back' });
}
const notes = (r) => r.notes.length > 0 && h('ul.plain', null, r.notes.map((n) => h('li', null, n)));
/** Said once more before it starts, because the app goes away for a moment. */
export function ask(ctx, r) {
  open((close) => h('div.pad', null, h('h2', null, `Update to ${r.version}`), notes(r),
    h('p', null, 'It is tried on a copy of your data, and then a backup is made. TensorSquare is away for about half a minute, and this page comes back by itself. If the new version does not start, you get this one back. You can go back later too.'),
    h('div.acts', null, btn('Update now', press(async () => { const { to } = await api('updates/install', { version: r.version }); close(); void wait(ctx, to); }), { main: true, f: 'go' }), btn('Not now', close, { quiet: true }))), { label: 'Update' });
}
/** Asks until it is done. The app stops and starts in between, so no answer is normal for a while. */
async function wait(ctx, to, back) {
  if (away) return;
  away = true;
  const now = h('span', null, back ? STEP.back : STEP.installing), dlg = open(() => h('div.pad', null, h('h2', null, `${back ? 'Going back' : 'Updating'} to ${to}`), h('p', { role: 'status' }, icon('clock'), ' ', now), h('p.muted', null, 'You can leave this page, it goes on without it.')), { label: back ? 'Going back' : 'Updating' });
  try {
    for (const end = Date.now() + 5 * 60_000; Date.now() < end;) {
      await nap(1500);
      const u = await api('updates').catch((e) => (e.status === 401 ? { gone: true } : null));
      if (u?.gone) return;
      if (u?.doing && idle(u.doing)) return void (await ctx.load('settings'));
      if (u?.doing) now.textContent = step(u.doing);
      if (!u || u.doing) continue;
      // The screens of the new version, not the ones this page still holds.
      if (u.version === to) return location.reload();
      const what = back ? 'It did not go back.' : `Version ${to} was not installed.`;
      toast(u.last?.why ? `${what} ${u.last.why}` : what, true);
      if (back && u.last?.again) { const w = await api(`wayback?to=${encodeURIComponent(to)}`).catch(() => null); if (w) { dlg.close(); goBack(ctx, u, w, true); } }
      return void (await ctx.load('settings'));
    }
    toast('This takes longer than it should. On that machine: tensorsquare status', true);
  } finally {
    away = false;
    dlg.close();
  }
}
