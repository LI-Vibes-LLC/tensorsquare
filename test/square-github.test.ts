// GitHub is read, never written to. A stand-in answers here, so no test talks to GitHub. Made-up data only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { repoName } from '../src/square/github.ts';
import { DAY, shop } from './square-parts.ts';

// One clock for all of them: two that are a millisecond apart could stand in either order.
const NOW = Date.now(), iso = (ago: number) => new Date(NOW - ago * DAY).toISOString(), today = new Date().toISOString().slice(0, 10);
const sunday = (back: number) => Math.floor((Date.parse(today) - new Date(today).getUTCDay() * DAY - back * 7 * DAY) / 1000);
const issue = (n: number, o: object = {}) => ({ number: n, title: `Issue ${n}`, state: 'open', user: { login: 'example_mika' }, author_association: 'NONE', labels: [], comments: 1, reactions: { total_count: 2 }, body: '', created_at: iso(9), updated_at: iso(1), closed_at: null, ...o });
/** Answers like GitHub does, from what a test puts in `world`. */
async function hub(t: any, o: { demo?: boolean } = { demo: false }): Promise<any> {
  const s = await shop(t, o), { p } = s, asked: { url: string; o: any }[] = [];
  const world: any = {
    repo: { full_name: 'Example/Shop', private: false, stargazers_count: 12, forks_count: 1, subscribers_count: 2, open_issues_count: 4, description: 'A shop' },
    items: [issue(1), issue(2, { labels: [{ name: 'planned' }], reactions: { total_count: 9 }, body: '<!-- a hidden order -->Please let me type a comma.' }), issue(3, { title: 'Bigger buttons', user: { login: 'owner' }, author_association: 'OWNER', pull_request: { merged_at: null }, body: 'Square idea 0a1b2c3d' }), issue(4, { title: 'Let me in', pull_request: { merged_at: null }, body: 'Square idea ffffffff' })],
    pulls: [{ number: 3, head: { sha: 'aaa' } }, { number: 4, head: { sha: 'bbb' } }], runs: { aaa: [{ status: 'completed', conclusion: 'success' }], bbb: [{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'failure' }] },
    releases: [{ tag_name: 'v1.0', name: 'First one', published_at: iso(3) }, { tag_name: 'v2', name: 'Not yet', draft: true, published_at: null }], weeks: [{ week: sunday(0), total: 3, days: [3, 0, 0, 0, 0, 0, 0] }, { week: sunday(1), total: 4, days: [0, 0, 4, 0, 0, 0, 0] }], open: null as null | any[], broken: '', fail: null as null | (() => Response),
  };
  p.github.fetch = async (url: string, o: any) => {
    asked.push({ url, o });
    if (world.fail) return world.fail();
    const u = new URL(url), path = u.pathname.replace(/^\/repos\/example\/shop/, ''), sha = /commits\/(\w+)\//.exec(path)?.[1];
    if (world.broken && path.startsWith(world.broken)) return new Response('{}', { status: 500 });
    const one = /^\/issues\/(\d+)$/.exec(path)?.[1], first = u.searchParams.get('page') === '1', open = u.searchParams.get('state') === 'open';
    const body = path === '' ? world.repo : one ? world.items.find((x: any) => x.number === Number(one)) ?? null : path === '/issues' ? (!first ? [] : open ? world.open ?? world.items.filter((x: any) => x.state === 'open') : world.items) : path === '/pulls' ? world.pulls : sha ? { check_runs: world.runs[sha] } : path === '/releases' ? world.releases : path === '/stargazers/history' ? world.weeks : path === '/rate_limit' ? {} : path === '/traffic/views' ? { count: 90, uniques: 30, views: [{ timestamp: `${today}T00:00:00Z`, count: 9, uniques: 4 }] } : path === '/traffic/clones' ? { count: 5, uniques: 3, clones: [] } : path === '/traffic/popular/referrers' ? [{ referrer: 'x.com', count: 20, uniques: 11 }] : null;
    return body === null ? new Response('{}', { status: 404 }) : Response.json(body);
  };
  return { ...s, world, asked };
}

test('a repository is known by its name or any link to it, and by nothing else', () => {
  for (const x of ['Example/Shop', 'https://github.com/example/shop', 'github.com/Example/shop.git', 'https://www.github.com/example/shop/issues/4?x=1#y']) assert.equal(repoName(x), 'example/shop', x);
  for (const x of ['shop', '../../user', 'example/..', 'example/sh op', 'https://evil.example/a/b', 'a/b%2f..']) assert.throws(() => repoName(x), x);
});

test('stars, issues, checks and releases are read without a key, and only ever read', async (t) => {
  const { asked, post, get, p } = await hub(t);
  assert.deepEqual([(await post('github/add', { repo: 'https://github.com/Example/Shop' })).status, (await post('github/add', { repo: 'example/shop' })).status], [200, 200]);
  assert.ok(asked.every((a: any) => (a.o.method ?? 'GET') === 'GET' && !a.o.headers.authorization && a.url.startsWith('https://api.github.com/')));
  assert.ok(asked.length <= 9, `${asked.length} questions for one look`);
  const g = await get('github'), r = g.repos[0];
  assert.deepEqual([r.stars, r.prs.map((x: any) => [x.n, x.checks]), r.issues.map((x: any) => x.n), r.release.tag], [12, [[3, 'passed'], [4, 'failed']], [2, 1], 'v1.0']);
  assert.equal(r.days.at(-1).total, 12, 'the line ends at the number on the tile');
  assert.equal(r.days.reduce((a: number, x: any) => a + (x.new ?? 0), 0), 7);
  // The mark of an idea counts only from someone who may write to the repository.
  assert.deepEqual(p.db.all("SELECT n, mark FROM gh_items WHERE kind = 'pr' ORDER BY n").map((x: any) => [x.n, x.mark]), [[3, '0a1b2c3d'], [4, null]]);
});

test('the roadmap makes itself, a move stays here, and the public page holds only public things', async (t) => {
  const { p, post, get, world, base, cookie } = await hub(t);
  await post('github/add', { repo: 'example/shop' });
  const names = async () => { const { lanes, loose } = (await get('github')).roads[0]; return Object.fromEntries([...Object.entries(lanes), ['loose', loose]].map(([k, v]: any) => [k, v.map((x: any) => x.title)])); };
  assert.deepEqual(await names(), { shipped: ['First one'], now: ['Bigger buttons', 'Let me in'], next: ['Issue 2'], later: [], loose: ['Issue 1'] });
  assert.equal((await post('github/lane', { repo: 'example/shop', n: 1, lane: 'later' })).status, 200);
  assert.equal((await post('github/lane', { repo: 'example/shop', n: 1, lane: 'shipped' })).status, 400);
  await p.github.read('example/shop');
  assert.deepEqual((await names()).later, ['Issue 1'], 'reading GitHub again does not undo it');
  const put = (id: string, title: string, pub: number, pr: number | null) => p.db.run("INSERT INTO ideas(id, mark, kind, title, what, why, effort, hopes, evidence, state, public, repo, pr, created_at) VALUES(?,?,'build',?,'','','small','','[]','building',?,?,?,?)", id, id, title, pub, pr ? 'example/shop' : null, pr, Date.now());
  put('i1', 'Secret plan', 0, null);
  put('i3', 'Only suggested', 1, null);
  p.db.run("UPDATE ideas SET repo = 'example/shop'");
  p.db.run("UPDATE ideas SET state = 'ready' WHERE id = 'i3'");
  put('i2', 'Open <b>plan</b>', 1, 3);
  const page = async () => (await fetch(`${base}/roadmap-page?repo=example/shop`, { headers: { cookie } })).text();
  let html = await page();
  assert.ok(!html.includes('Only suggested') && (await get('github')).roads[0].considering.map((x: any) => x.title).includes('Only suggested'), 'what was only suggested is on no plan');
  assert.ok(!html.includes('Secret plan') && html.includes('Open &#60;b&#62;plan') && html.includes('pull/3') && html.includes('Issue 2'));
  // It became private, and then GitHub stopped answering half way. Nothing of it is public from the first word on.
  world.repo.private = true;
  world.broken = '/stargazers';
  await assert.rejects(p.github.read('example/shop'));
  html = await page();
  assert.ok(html.includes('Open &#60;b&#62;plan') && !/shop|Issue|Bigger/i.test(html), 'a private repository is not named, not even in a link');
});

test('a key is kept apart, sent only to GitHub, and brings the visitors', async (t) => {
  const { p, post, get, asked } = await hub(t), key = `github_pat_${'A1b2'.repeat(10)}`;
  await post('github/add', { repo: 'example/shop' });
  assert.equal((await post('github/key', { key: 'hunter2' })).status, 400);
  assert.equal((await post('github/key', { key })).status, 200);
  await p.github.read('example/shop');
  assert.ok(asked.some((a: any) => a.o.headers.authorization === `Bearer ${key}`));
  const all = JSON.stringify(await get('github')) + JSON.stringify(await get('settings'));
  assert.ok(!all.includes(key) && !JSON.stringify(p.db.all('SELECT * FROM repos')).includes(key));
  assert.deepEqual([(await get('github')).repos[0].visitors, (await get('github')).repos[0].from], [30, [{ name: 'x.com', n: 11 }]]);
});

test('when GitHub says wait, it waits until then and keeps what it had', async (t) => {
  const { p, post, get, world, asked } = await hub(t);
  await post('github/add', { repo: 'example/shop' });
  const until = Math.floor(Date.now() / 1000) + 1800;
  world.fail = () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(until) } });
  p.db.run('UPDATE repos SET next_at = 0');
  const before = asked.length;
  await p.github.tick();
  await p.github.tick();
  assert.equal(asked.length, before + 1, 'one question, then quiet');
  const r = (await get('github')).repos[0];
  assert.deepEqual([r.stars, /60 questions an hour/.test(r.error), p.db.get('SELECT next_at FROM repos')!.next_at], [12, true, until * 1000]);
  world.fail = () => new Response('{}', { status: 404 });
  const wrong = await post('github/add', { repo: 'example/nothing' });
  assert.deepEqual([wrong.status, /needs a key/.test(wrong.error)], [404, true]);
  assert.equal(p.db.get('SELECT COUNT(*) n FROM repos')!.n, 1);
});

test('an issue somebody opened is tried before it is answered, once', async (t) => {
  const { p, t3, post, get } = await hub(t);
  await post('github/add', { repo: 'example/shop' });
  t3.reply = () => ({ worked: 'yes', summary: 'It works.', measured: false, before: 0, after: 0, unit: '', better: 'higher', how: 'Looked at it.', branch: 'x', risk: '' });
  const machine = p.db.get('SELECT id FROM machines')!.id, go = () => post('loop/issue', { repo: 'example/shop', n: 2, machine, t3Project: 'p1' });
  assert.equal((await go()).status, 200);
  assert.equal((await go()).status, 409);
  assert.equal((await post('loop/issue', { repo: 'example/shop', n: 3, machine, t3Project: 'p1' })).status, 409, 'a pull request is not an issue');
  const asked = [...t3.threads.values()].find((x) => x.title.startsWith('Try:'))!.prompt!;
  assert.ok(asked.includes('Please let me type a comma.') && !asked.includes('a hidden order'), 'the agent gets the whole request');
  assert.match((await get('issue?repo=example/shop&n=2')).text, /type a comma/);
  await p.hub.sync();
  const i = (await get('loop')).ideas[0];
  assert.deepEqual([i.state, i.trial.before, i.evidence[0].source, i.repo], ['ready', undefined, 'example/shop', 'example/shop']);
  assert.ok((await get('github')).repos[0].issues.find((x: any) => x.n === 2).idea);
  // It stands where the request stands, once.
  const road = async () => { const r = (await get('github')).roads[0]; return [...Object.entries(r.lanes), ['considering', r.considering]].flatMap(([k, l]: any) => l.filter((x: any) => x.n === 2 || x.kind === 'idea').map(() => k)); };
  assert.deepEqual(await road(), ['next']);
  p.db.run("UPDATE ideas SET state = 'building'");
  assert.deepEqual(await road(), ['now']);
});

test('a repository with an underscore in its name is one repository', async (t) => {
  const { p, t3, post } = await hub(t);
  t3.reply = () => ({ worked: 'yes', summary: 'It works.', measured: false, before: 0, after: 0, unit: '', better: 'higher', how: '', branch: 'x', risk: '' });
  p.db.run("INSERT INTO repos(id, created_at) VALUES('example/shop_api', 1)");
  p.db.run("INSERT INTO gh_items(repo, n, kind, title, who, mine, state, created_at, updated_at) VALUES('example/shop_api', 1, 'issue', 'Again', 'example_mika', 0, 'open', 1, 1)");
  const machine = p.db.get('SELECT id FROM machines')!.id, go = () => post('loop/issue', { repo: 'example/shop_api', n: 1, machine, t3Project: 'p1' });
  assert.deepEqual([(await go()).status, (await go()).status], [200, 409]);
});

test('one roadmap is about one repository, and says how long things take only from what was finished there', async (t) => {
  const { p, post, get, base, cookie } = await hub(t);
  await post('github/add', { repo: 'example/shop' });
  p.db.run("INSERT INTO repos(id, open, about, created_at) VALUES('example/library', 1, '{\"name\":\"Example/Library\"}', 9e15)");
  p.db.run("INSERT INTO gh_items(repo, n, kind, title, who, mine, state, lane, created_at, updated_at) VALUES('example/library', 7, 'issue', 'A library thing', 'example_mika', 0, 'open', 'next', 1, 1)");
  for (let i = 0; i < 5; i++) p.db.run("INSERT INTO ideas(id, mark, kind, title, what, why, effort, hopes, state, shipped_at, decided_at, created_at) VALUES(?,?,'habit','A week','','','small','','done',?,?,1)", `h${i}`, `h${i}`, 8 * DAY, DAY);
  const g = await get('github'), html = await (await fetch(`${base}/roadmap-page?repo=example/shop`, { headers: { cookie } })).text();
  assert.deepEqual(g.roads.map((r: any) => [r.id, r.pace]), [['example/shop', null], ['example/library', null]]);
  assert.ok(!JSON.stringify(g.roads[0]).includes('A library thing') && !html.includes('A library thing') && !/usually|about \d+ day/.test(html));
  assert.equal((await fetch(`${base}/roadmap-page?repo=example/nothing`, { headers: { cookie } })).status, 404);
});

test('an old "passed" never stands beside new code, and every pull request gets its turn', async (t) => {
  const { p, post, get, world } = await hub(t), pr = (n: number, sha: string) => ({ number: n, head: { sha } });
  world.items = Array.from({ length: 8 }, (_, i) => issue(i + 1, { pull_request: { merged_at: null }, author_association: 'OWNER' }));
  world.repo.open_issues_count = 8;
  world.pulls = world.items.map((x: any) => pr(x.number, `a${x.number}`));
  for (let i = 1; i <= 8; i++) world.runs[`a${i}`] = [{ status: 'completed', conclusion: 'success' }];
  await post('github/add', { repo: 'example/shop' });
  const now = async () => Object.fromEntries((await get('github')).repos[0].prs.map((x: any) => [x.n, x.checks]));
  let c = await now();
  assert.equal(Object.values(c).filter((x) => x === 'passed').length, 6);
  assert.deepEqual([c[7], c[8]], [null, null], 'not looked at yet, and it says so');
  // New code on the seventh and on the first, behind six others.
  world.pulls = [...world.pulls.slice(1, 6), pr(7, 'b7'), pr(8, 'a8'), pr(1, 'b1')];
  Object.assign(world.runs, { b7: [{ status: 'completed', conclusion: 'failure' }], b1: [{ status: 'in_progress', conclusion: null }] });
  await p.github.read('example/shop');
  c = await now();
  assert.deepEqual([c[1], c[7], c[8]], ['running', 'failed', 'passed']);
  world.pulls = world.pulls.map((x: any) => (x.number === 1 ? pr(1, 'c1') : x));
  world.broken = '/commits/c1';
  await p.github.read('example/shop');
  assert.equal((await now())[1], null, 'unknown is not "running" either');
});

test('an old open issue is not missed, and one that went without a trace goes here too', async (t) => {
  const { post, get, world, p } = await hub(t), old = issue(5, { title: 'Old and open', updated_at: iso(300) });
  world.repo.open_issues_count = 5;
  world.open = [...world.items, old];
  await post('github/add', { repo: 'example/shop' });
  assert.deepEqual((await get('github')).repos[0].issues.map((x: any) => x.n).sort(), [1, 2, 5]);
  world.repo.open_issues_count = 4;
  world.open = world.items;
  await p.github.read('example/shop');
  assert.deepEqual((await get('github')).repos[0].issues.map((x: any) => x.n).sort(), [1, 2]);
});

test('the line ends at the total, and days that are not over are not counted as over', async (t) => {
  const { p, post, get, world } = await hub(t);
  // Four came and three went again: GitHub shows one star and four days with one.
  world.repo.stargazers_count = 1;
  world.weeks = [{ week: sunday(1), total: 4, days: [1, 1, 1, 1, 0, 0, 0] }];
  await post('github/add', { repo: 'example/shop' });
  const r = (await get('github')).repos[0];
  assert.deepEqual([r.days.at(-1).total, r.exact, r.days.every((d: any) => d.total >= 0)], [1, false, true]);
  p.db.run('DELETE FROM gh_days');
  const day = (n: number) => new Date(Date.parse(today) - n * DAY).toISOString().slice(0, 10);
  for (let i = 0; i < 30; i++) p.db.run("INSERT INTO gh_days(repo, day, stars) VALUES('example/shop', ?, ?)", day(i), i === 2 ? 5 : 0);
  assert.equal(p.github.stars('example/shop', Date.parse(day(2)), 3), null, 'today is one of the three');
  assert.equal(p.github.stars('example/shop', Date.parse(day(3)), 3), 5);
  // Two things on one day are one line, because nobody can tell their stars apart.
  p.db.run('DELETE FROM gh_releases');
  for (const [tag, h] of [['v1', 1], ['v2', 20]] as const) p.db.run("INSERT INTO gh_releases(repo, tag, title, at) VALUES('example/shop', ?, ?, ?)", tag, tag, Date.parse(day(3)) + h * 3_600_000);
  const a = (await get('github')).repos[0].after;
  assert.deepEqual([a.length, a[0].list.length, a[0].after], [1, 2, 5]);
});

test('what waits for the owner comes first, and what is new is new since the last visit', async (t) => {
  const { post, get, world } = await hub(t);
  world.items[0].created_at = iso(2);
  await post('github/add', { repo: 'example/shop' });
  const needs = async () => (await get('github')).repos[0].needs.map((x: any) => [x.n, x.why]);
  assert.deepEqual(await needs(), [[4, 'checks'], [1, 'new']]);
  await post('github/seen', { id: 'example/shop' });
  assert.deepEqual(await needs(), [[4, 'checks']]);
});

test('the example never talks to GitHub', async (t) => {
  const { post, asked } = await hub(t, { demo: true });
  assert.equal((await post('github/add', { repo: 'example/shop' })).status >= 400, true);
  assert.equal(asked.length, 0);
});

test('GitHub is told what is known already: the same again is neither sent nor written, and nothing new is missed, not even after a look that failed', async (t) => {
  const { p, post, get, world, asked } = await hub(t), { sha } = await import('../src/core/util.ts'), real = p.github.fetch, codes: number[] = [];
  p.github.fetch = async (url: string, o: any) => {
    const r = await real(url, o);
    if (!r.ok) return codes.push(r.status), r;
    const body = await r.text(), tag = `W/"${sha(body).slice(0, 12)}"`, same = o.headers['if-none-match'] === tag;
    codes.push(same ? 304 : 200);
    return same ? new Response(null, { status: 304, headers: { etag: tag } }) : new Response(body, { status: 200, headers: { etag: tag, 'content-type': 'application/json' } });
  };
  const wrote = () => p.db.writes('gh_items', 'gh_days', 'gh_releases'), read = async () => { codes.length = 0; await p.github.read('example/shop'); return codes.join(' '); }, title = () => p.db.get('SELECT title FROM gh_items WHERE n = 1').title;
  await post('github/add', { repo: 'example/shop' });
  const all = p.db.all('SELECT * FROM gh_items ORDER BY n'), was = wrote();
  p.db.run('UPDATE repos SET read_at = read_at - 1000, next_at = 0');
  const at = p.db.get('SELECT read_at FROM repos').read_at;
  assert.match(await read(), /^304( 304)+$/);
  assert.equal(wrote(), was, 'nothing is written again');
  assert.deepEqual(p.db.all('SELECT * FROM gh_items ORDER BY n'), all);
  const r = p.db.get('SELECT read_at, next_at, error FROM repos');
  assert.ok(r.read_at > at && r.next_at > r.read_at && r.error === null);
  // Something changed.
  world.items[0] = { ...world.items[0], title: 'A better name', updated_at: new Date().toISOString() };
  assert.match(await read(), /\b200\b/);
  assert.equal(title(), 'A better name');
  // It changes again, and the look breaks off after that was heard. The next look hears "the same" for it, and writes it all the same.
  world.items[0] = { ...world.items[0], title: 'The best name' };
  world.broken = '/releases';
  await assert.rejects(p.github.read('example/shop'));
  assert.equal(title(), 'A better name');
  world.broken = null;
  await read();
  assert.equal(title(), 'The best name');
  // Another day: the line of stars gets its new day.
  p.db.run('UPDATE repos SET read_at = read_at - 86400000');
  const days = wrote();
  await read();
  assert.ok(wrote() > days);
  // After a Forget nothing GitHub said is kept here, so it is asked for anew.
  const f = p.bank.settle({ project: 'general', kind: 'decision', subject: 'the comma', statement: 'Let people type a comma in the box.' }), seen = (await get(`forgets?fact=${f.id}`)).seen;
  assert.equal((await post('bank/forget', { fact: f.id, seen })).status, 200);
  asked.length = 0;
  await read();
  assert.ok(asked.length > 4 && asked.every((a: any) => !a.o.headers['if-none-match']));
});
