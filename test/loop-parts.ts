// Shared by the tests of the Loop: a Square with one goal, and agents that answer what a test wants them to. Made-up data only.
import { KEY, nap, shop } from './square-parts.ts';
import { wire } from '../src/t3client.ts';

export const QUOTE = 'We cut the form to four fields and people stopped giving up halfway.';
/** Stands for words that are really in what was brought in. The helper below puts the right name on it. */
export const SEEN = [{ ref: 'SEEN', url: '', quote: QUOTE }];
export const idea = (o: object = {}) => ({ kind: 'build', title: 'Ask for four fields', what: 'The form asks four things and fills in the rest.', why: 'Long forms lose people.', hopes: 'A new person is done in half the time.', effort: 'small', recommended: true, against: '', evidence: SEEN, ...o });
export const trial = (o: object = {}) => ({ worked: 'yes', summary: 'The form asks four things now.', measured: true, before: 74, after: 31, unit: 'seconds to fill in the form', better: 'lower', how: 'Ran the form test ten times, middle one.', branch: 'try-four-fields', risk: 'Nobody checked it on a phone.', ...o });
/** An agent that sorts what was brought in, or looks around. */
export const READS = /^(Look around|Sort what came in)/;
/** One more project on the same machine, with a repository on GitHub. */
export const second = (p: any, t3: any, machine: string, name: string) => {
  t3.projects.push({ id: 'p2', title: name, workspaceRoot: `/home/example/${name}`, repositoryIdentity: { canonicalKey: `github.com/example/${name}` }, env: t3.environmentId });
  p.db.run('INSERT INTO settings(key, value) VALUES(?, ?)', `t3p:${machine}:p2`, JSON.stringify({ key: `github.com/example/${name}`, title: name }));
};
/** A Square with one goal for one project, and answers for each kind of helper. Its goal needs no asking, unless `ask`. */
export async function loop(t: any, o: { ideas?: object[]; trial?: object | ((n: number) => object); kind?: string; demo?: boolean; bring?: boolean; ask?: boolean } = {}) {
  const s = await shop(t, { demo: o.demo }), { p, t3 } = s;
  p.settings.set({ nightlyCap: 20 });
  let n = 0;
  const say = { ideas: o.ideas ?? [idea()], findings: [], rest: null, trial: o.trial ?? trial() } as { ideas: object[]; findings: object[]; rest: object[] | null; trial: any };
  // Each idea rests on a note of its own, as long as there are enough of them.
  const real = (x: any, list: object[]) => { const refs = [...String(x.prompt).matchAll(/<found ref="(find_[^"]+)"[^>]*>\n([^<]*)/g)].filter((m) => m[2]!.includes(QUOTE)).map((m) => m[1]); return list.map((o, i) => JSON.parse(JSON.stringify(o).replaceAll('"SEEN"', JSON.stringify(refs[i] ?? refs[0] ?? 'none')))); };
  const refs = (x: any) => [...String(x.prompt).matchAll(/<found ref="([^"]+)"/g)].map((m) => ({ ref: m[1], why: 'Not for you.' }));
  t3.reply = (x: any) => (READS.test(x.title) ? { ideas: real(x, say.ideas), findings: real(x, say.findings), rest: say.rest ?? refs(x), looked: 'Read two pages.', skipped: '' } : x.title.startsWith('Try:') ? (typeof say.trial === 'function' ? say.trial(n++) : say.trial) : { pieces: [{ title: 'Receipts', text: '14 old cases. One receipt each.', sources: [{ claim: '14 old cases', ref: 'task-1', quote: '14 old cases were checked and all of them send one receipt.' }], guessed: [], guess: { views: 300, because: 'Short.' } }] });
  // Every sort has something new to rest on, unless a test wants to see what happens without.
  const sort = p.loop.sort.bind(p.loop);
  let k = 0;
  if (o.bring !== false) p.loop.sort = (...a: any[]) => { for (let i = 0; i < Math.max(1, say.ideas.length); i++) p.loop.bring({ text: `${QUOTE} Note ${++k}.` }, 'You'); return sort(...a); };
  const machine = p.db.get('SELECT id FROM machines')!.id as string, aim = p.loop.saveAim({ kind: o.kind ?? 'build', title: 'Make the form easy', look: 'What makes people give up?', auto: !o.ask, ...(o.kind === 'reach' ? {} : { machine, t3Project: 'p1' }) });
  /** Until every helper has handed back and what that started has too: nothing moved for three looks in a row. A busy computer takes more of them. */
  const round = async () => {
    const at = () => JSON.stringify([t3.calls.filter((c: any) => c.name === 't3_thread_launch').length, p.db.all('SELECT id, state, thread_id FROM ideas'), p.db.all('SELECT id, run IS NULL AS over FROM looks')]);
    for (let i = 0, same = 0, was = ''; i < 25 && (i < 4 || same < 3); i++) {
      const began = Date.now();
      await p.hub.sync();
      await nap(Math.max(40, 2 * (Date.now() - began)));
      const now = at();
      same = now === was ? same + 1 : 0;
      was = now;
    }
    p.loop.follow();
  };
  const all = () => p.db.all('SELECT * FROM ideas ORDER BY created_at, rowid');
  const launched = () => t3.calls.filter((c: any) => c.name === 't3_thread_launch').map((c: any) => c.args);
  return { ...s, say, aim, machine, round, all, launched };
}
/** A Square with a goal that asks first, and a quick way to put an idea anywhere in the Loop. */
export async function shelf(t: any, o: any = {}) {
  const s = await loop(t, { ask: true, bring: false, ...o }), { p, aim, machine, launched } = s;
  let n = 0;
  const seed = (id: string, state = 'queued', more: object = {}) => p.db.run(...(() => {
    const now = Date.now(), v: any = { id, mark: `m${id}`.slice(0, 8).padEnd(8, '0'), aim: aim.id, kind: 'build', title: id, what: `What ${id} does.`, why: 'A reason.', effort: 'small', hopes: 'Good.', evidence: '[]', project: KEY, on_project: 'p1', on_machine: machine, created_at: now + ++n, since: now, state, ...(state === 'queued' ? { queued_at: now, queued_by: 'You', ord: n } : {}), ...more };
    return [`INSERT INTO ideas(${Object.keys(v).join(', ')}) VALUES(${Object.keys(v).map(() => '?').join(',')})`, ...Object.values(v)] as [string, ...any[]];
  })());
  const row = (id: string) => p.db.get('SELECT * FROM ideas WHERE id = ?', id)!, tries = () => launched().map((x: any) => String(x.title)).filter((x: string) => x.startsWith('Try: ')).map((x: string) => x.slice(5).replace(/ \(.*/, ''));
  const facts = () => p.db.all("SELECT project, level, status, statement FROM bank_facts WHERE status IN ('current','suggested') AND kind = 'lesson' ORDER BY recorded, id");
  return { ...s, seed, row, tries, facts };
}
export const done = JSON.stringify(trial());
/** The first question to T3 Code to start something never gets there, and `then` happens while nobody knows. Says how many were asked. */
export function never(t: any, then: () => unknown): () => number {
  const { send } = wire;
  let n = 0;
  t.after(() => void (wire.send = send));
  wire.send = async (u, o, ms, lookup) => {
    if (u.endsWith('/mcp') && JSON.parse(o.body).params?.name === 't3_thread_launch' && n++ === 0) {
      await then();
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    }
    return send(u, o, ms, lookup);
  };
  return () => n;
}
/** The owner's own page, or a bot's post on X: words that a program can find where they were brought in. */
export const mine = (p: any, text = QUOTE, url = '') => p.loop.bring({ text, ...(url ? { url } : {}) }, 'You').id as string;
export const from = (ref: string, o: object = {}) => idea({ evidence: [{ ref, url: '', quote: QUOTE }], ...o });
export const learned = (ref: string, o: object = {}) => ({ says: 'Shorter forms get finished more often.', means: 'Ask less.', ref, url: '', quote: QUOTE, recommended: true, ...o });
