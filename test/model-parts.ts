// Shared by the tests about model tests: a stand-in T3 Code that knows two models, a site and a mailbox. Made-up data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { LIVE, web } from './site-parts.ts';

export const ONE = { name: 'Alder 5.6', agent: 'claudeAgent', model: 'alder-5-6' }, TWO = { name: 'Birch 6.3', agent: 'codex', model: 'birch-6-3' };
/** The stand-in knows two models, and says what each of them did. */
export async function bench(t: any, o: { connect?: boolean } = {}) {
  const s = await web(t, o) as any, { t3, p, post, get } = s;
  t3.tool = ((was) => (name: string, a: any) => (name === 'orchestrator_capabilities' ? { providers: [{ providerInstanceId: 'claudeAgent', displayName: 'One', models: [{ id: ONE.model }] }, { providerInstanceId: 'codex', displayName: 'Two', models: [{ id: TWO.model }] }] } : was(name, a)))(t3.tool.bind(t3));
  t3.work = 900;
  const runs = () => [...t3.threads.values()].filter((x: any) => /TensorSquare model test/.test(x.title)) as any[], now = () => p.db.get('SELECT * FROM model_tests')! as any, one = (id: string) => get(`test?id=${id}`);
  /** The one that works now is done, and says so. It took that many minutes. */
  const done = async (min: number, said = 'I built the page. It has 3 buttons and one of them does nothing.', status = 'completed') => {
    const x = runs().find((y) => y.status === 'running')!;
    x.turns[0].startedAt = new Date(Date.now() - min * 60_000).toISOString();
    x.turns[0].completedAt = new Date().toISOString();
    t3.push(x, 'agent', said);
    Object.assign(x, { status, until: undefined, updatedAt: new Date().toISOString() });
    await p.hub.sync();
  };
  /** Gives the helper of this kind its answer. */
  const reply = async (title: RegExp, out: any) => {
    const x = [...t3.threads.values()].find((y: any) => title.test(y.title) && y.output === undefined && y.status === 'running') as any;
    assert.ok(x, `no helper called ${title}`);
    Object.assign(x, { output: typeof out === 'function' ? out(x) : out, status: 'completed', until: undefined });
    await p.hub.sync();
    return x;
  };
  const draft = async (more: object = {}) => {
    const x = await post('tests/make', { title: 'A page with buttons' });
    assert.equal(x.status, 200, x.error);
    const y = await post('tests/edit', { id: x.id, rev: x.rev, prompt: 'Build a page with three buttons.', question: 'Which page is nicer?', minutes: 60, models: [ONE, TWO], machine: t3.environmentId, t3Project: 'p1', ...more });
    assert.equal(y.status, 200, y.error);
    return y;
  };
  const words = (q = 'It has 3 buttons and one of them does nothing.') => ({
    entries: ['A', 'B'].map((letter) => ({ letter, summary: `${letter} made a page with 3 buttons.`, wrong: ['One button does nothing.'], sources: [{ claim: `${letter} made a page with 3 buttons.`, ref: letter, quote: q }] })),
    posts: [{ title: 'Two models, one page', text: 'I asked two models for the same page. Tomorrow you vote.', sources: [], guessed: [], guess: { views: 10, because: 'Small.' } }, { title: 'Oops', text: 'Alder 5.6 forgot a button.', sources: [], guessed: [], guess: { views: 10, because: 'Small.' } }],
  });
  /** Run, described and with something to see: ready for the website. */
  const ready = async (more: object = {}) => {
    let x = await draft(more);
    x = await post('tests/start', { id: x.id, rev: x.rev });
    assert.equal(x.status, 200, x.error);
    await done(46);
    await done(37);
    await reply(/Describe a model test/, words());
    x = await one(x.id);
    for (const on of ['A', 'B']) {
      x = await post('tests/show', { id: x.id, rev: x.rev, on, value: `https://youtu.be/abc${on}ef12345`, alt: `The page of ${on}` });
      assert.equal(x.status, 200, x.error);
    }
    return x;
  };
  const up = async (x: any) => {
    const r = await post('tests/site', { id: x.id, rev: x.rev });
    assert.equal(r.status, 200, r.error);
    await s.go('send', x.id, 'preview');
    await s.go('publish', x.id, 'live');
    return one(x.id);
  };
  const vote = async (id: string, choice: string) => (await s.reachSite(new Request(`${LIVE}/api/vote`, { method: 'POST', headers: { origin: LIVE, 'content-type': 'application/json' }, body: JSON.stringify({ id, choice, voter: randomUUID() }) }))).json();
  return { ...s, runs, now, one, done, reply, draft, ready, up, vote, words };
}
