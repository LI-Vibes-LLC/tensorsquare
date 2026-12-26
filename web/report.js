// A problem with TensorSquare itself: the report, whole, before anybody else sees it. Nothing here sends it by itself. The way out is GitHub's own form, which the owner opens and submits.
import { api, btn, copy, field, h, open, paint, plural, press, toast } from './ui.js';

const WHERE = [['unsure', 'Not sure'], ['screens', 'The screens'], ['memory', 'TensorBank (the memory)'], ['connecting', 'Connecting T3 Code or another app'], ['agents', 'What agents do in the Square'], ['install', 'Install, setup, update or going back'], ['docs', 'The guides']];
const EMPTY = { what: '', steps: '', logs: '', area: 'unsure' };

export async function reportDialog(ctx) {
  // An agent's report waits at the server. One the owner writes lives in this window only, and nowhere else: not in the browser's storage either, because it may hold what nobody should keep.
  const first = await api('report');
  let r = first.draft, form = !r, v = { ...EMPTY }, clock = 0;
  let mine = r?.id ?? null, went = false;
  const now = () => ctx.S.data.make, erased = first.erased;
  const d = open((close) => {
    const body = h('div.pad'), draw = () => paint(body, ...(form ? write() : read()));
    /** Dropped in another window, replaced, too old, or something was forgotten since: then these words go nowhere. */
    const stale = () => { const n = now(); return !!n && (n.erased !== erased || (!!mine && r?.id === mine && !form && !went && n.report?.id !== mine)); };
    const gone = () => { v = { ...EMPTY }; r = null; close(); toast('That report does not wait any more, so it was closed.'); };
    clock = setInterval(() => stale() && gone(), 1000);
    const make = press(async () => {
      const says = { ...v }, got = await api('report/make', says);
      r = got;
      // Typed on meanwhile: then the form stays, with all of it.
      if (Object.keys(says).every((k) => says[k] === v[k])) { form = false; draw(); } else toast('Written. What you typed since then is still here: press again when it is done.');
    });
    const box = (k, rows, max, o = {}) => h('textarea', { rows, maxLength: max, value: v[k], oninput: (e) => { v[k] = e.target.value; }, 'data-f': `report-${k}`, ...o });
    const write = () => [h('h2', null, 'Report a problem'), h('p.muted', null, 'Write what happened. What is private is taken out, and you read all of it before you send it yourself. An agent of yours can write it too: “Report this problem with TensorSquare.”'),
      h('form.report', { onsubmit: (e) => { e.preventDefault(); void make(e); } },
        field('What happened', box('what', 4, 6000, { required: true }), 'What you did, what you expected, and what came instead'),
        field('Steps to show it', box('steps', 4, 6000, { required: true, placeholder: '1. ...\n2. ...' })),
        field('Where', h('select', { value: v.area, onchange: (e) => { v.area = e.target.value; } }, WHERE.map(([x, n]) => h('option', { value: x }, n)))),
        field('What it printed', box('logs', 3, 20000), 'If there is something. “tensorsquare doctor --share” says a lot'),
        h('div.acts', null, h('button.btn.main', { type: 'submit', 'data-f': 'reportmake' }, 'Show me the report'), btn('Close', close, { quiet: true })))];
    const all = () => { const f = r.fields; return `${r.title}\n\n## What happened\n${f.what}\n\n## Steps to show it\n${f.steps}\n\n## How I run it\n${f.install}, version ${f.version}\n\n## Where\n${f.area}\n\n## What it printed\n${f.logs}\n`; };
    const read = () => {
      const f = r.fields, k = r.known, near = k.newer || k.guide.length || k.issues.length;
      return [h('h2', null, 'Your report, before it is sent'),
        went ? h('p', null, h('b', null, 'GitHub has this text now. '), 'Go on in the window that opened: everybody can read it once you press Submit there. It does not wait here any more, and it goes when you close this.') : h('p', null, h('b', null, 'Nothing was sent. '), `The button below takes this text to GitHub, into its form. Everybody can read it once you press Submit there. ${r.masked ? `${plural(r.masked, 'private thing was', 'private things were')} taken out` : 'Nothing private was found'}, but only you know every private word, so read it first.`),
        near && !went && h('section.note', null, h('h3', null, 'Is it one of these?'), h('ul.plain', null,
          k.newer && h('li', null, `Version ${k.newer} is ready and may have repaired it. `, btn('Look at it', () => { close(); ctx.go('settings'); }, { quiet: true, f: 'reportnewer' })),
          k.guide.map((x) => h('li', null, h('details', { 'data-f': `known:${x.title}` }, h('summary', null, `Known: ${x.title}`), h('p', null, x.text.replace(/\*\*|`/g, ''))))),
          k.issues.map((x) => h('li', null, h('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, `#${x.n} ${x.title}`), x.open ? '' : ' (closed)')))),
        !k.looked && !ctx.S.demo && h('p.muted', null, 'GitHub could not be asked whether somebody reported it before.'),
        h('dl.report', null, [['Title', r.title], ['What happened', f.what], ['Steps to show it', f.steps], ['What it printed', f.logs]].map(([n, t]) => [h('dt', null, n), h('dd', null, h('pre', null, t))])),
        h('p.muted', null, `Also in the form: ${f.install}. Version ${f.version}. Where: ${f.area}.`),
        r.cut && h('p.muted', null, 'It was too long for the form, so the end of a part is missing. You can add it on GitHub.'),
        h('div.acts', null, btn(went ? 'Take it there again' : 'Take it to GitHub’s form', press(async () => {
            // The window is opened with the press, or the browser would stop it. It goes on only when the Square says that this is still the one.
            const w = window.open('', '_blank'), at = r.url, id = r.id;
            if (w) w.opener = null;
            const is = await api('report').catch((e) => { w?.close(); throw e; });
            if (!r || is.erased !== erased || (id === mine && !went && is.draft?.id !== mine)) { w?.close(); return void gone(); }
            if (!w) return void toast('Your browser did not open a window. Allow it for this page, or copy the text.', true);
            w.location.replace(at);
            // It is on its way, so it does not wait here any more, and another task can write one. This window still has it, in case GitHub asks for a sign-in first.
            went = true;
            if (mine) { await api('report/drop', { id: mine }).catch(() => undefined); mine = null; await ctx.load('make'); }
            draw();
          }), { main: true, f: 'reportopen' }),
          btn('Copy the text', () => copy(all(), 'Copied. Nothing was sent'), { f: 'reportcopy' }),
          btn('Change it', () => { went = false; v = { what: f.what, steps: f.steps, logs: r.said, area: r.area }; form = true; draw(); }, { quiet: true, f: 'reportchange' }),
          went ? btn('Close', close, { quiet: true, f: 'reportclose' }) : btn('Drop it', press(async () => { if (mine) await api('report/drop', { id: mine }).catch((e) => { if (e.status !== 409) throw e; }); close(); await ctx.load('make'); toast('Dropped. Nothing was sent.'); }), { quiet: true, f: 'reportdrop' }))];
    };
    draw();
    return body;
  }, { label: 'Report a problem', holds: () => !!r || ['what', 'steps', 'logs'].some((k) => v[k].trim()), onclose: () => { clearInterval(clock); v = { ...EMPTY }; r = null; } });
  return d;
}
/** On Make, while one waits to be read. */
export const reportWaits = (ctx, at) => at && h('article.ask', null, h('header', null, h('i.sq.need'), h('span.grow', null, h('b', null, 'A problem report is ready for you to read'))), h('p', null, 'An agent wrote it. Nothing was sent. You decide whether it goes to GitHub.'),
  h('footer', null, h('span.grow'), btn('Drop it', press(async () => { await api('report/drop', { id: at.id }); await ctx.load('make'); }, 'Dropped. Nothing was sent.'), { quiet: true, f: 'reportno' }), btn('Read it', press(() => reportDialog(ctx)), { main: true, f: 'reportread' })));
