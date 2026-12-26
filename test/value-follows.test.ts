// A decision keeps its value beside its sentence. Whoever changed only the sentence ("$29" to "$49") kept the old value, so the memory said both,
// and no task was named that had been told the old one. The value goes with the sentence now, whichever way it is changed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-ignore: plain JavaScript, on purpose
import { valueAfter } from '../web/rules.js';
import { door } from './agents-parts.ts';
import { KEY, shop } from './square-parts.ts';

test('a value stays while its sentence still says it, follows it when it changes, and goes when nobody can tell', () => {
  for (const [value, was, now, then] of [
    ['$29', 'Pro costs $29 a month.', 'Pro costs $49 a month.', '$49'], ['$29', 'Pro costs $29 a month.', 'Pro costs $49 a month from 1 March.', '$49'], ['$29', 'Pro costs $29.', 'Pro costs $290.', '$290'], ['$29', 'Pro costs $29.', 'Pro costs $29.50.', '$29.50'],
    ['$29/mo', 'Pro costs $29 a month.', 'Pro costs $49 a month.', '$49 a month'], ['29 USD', 'Pro costs $29.', 'Pro costs $49.', '$49'], ['$1,200', 'The plan is $1,200 a year.', 'The plan is $1200 a year, paid at once.', '$1,200'], ['$29', 'Pro costs $29.', 'Pro costs €29.', '€29'],
    ['30 days', 'Backups are kept for 30 days.', 'Backups are kept for 14 days.', '14 days'], ['30 days', 'Backups are kept for 30 days.', 'Backups are kept for 30 weeks.', '30 weeks'], ['30 days', 'Backups are kept for 30 days.', 'Backups are kept for 30 days, in 2 places.', '30 days'],
    ['1 March', 'The beta ends on 1 March.', 'The beta ends on 8 March.', '8 March'], ['30', 'Backups are kept for 30 days.', 'Backups are kept for 30 days, always.', '30'],
    // The old one named as the old one.
    ['$29', 'Pro costs $29.', 'Pro costs $49, was $29.', '$49'], ['$29', 'Pro costs $29.', 'Pro costs $49, not $29.', '$49'], ['main', 'We deploy from main.', 'We deploy from release, not main.', ''],
    // Two that could be it: none is taken.
    ['$29', 'Pro costs $29.', 'Pro costs $29, or $49 for a team.', ''], ['$29', 'Pro costs $29.', 'Pro costs $39, or $49 for a team.', ''], ['$29', 'Pro costs $29.', 'Pro is free.', ''],
    // Words.
    ['main', 'We deploy from main.', 'We deploy from release.', ''], ['main', 'We deploy from main.', 'We deploy from main, on Mondays.', 'main'], ['main', 'We deploy from main.', 'We deploy from mainline.', ''], ['Postgres', 'We use Postgres.', 'The database is postgres.', 'Postgres'],
    // How long it buys, the sign, the currency and a name are part of it.
    ['$29/month', 'Pro costs $29/month.', 'Pro costs $29/year.', '$29/year'], ['$29/month', 'Pro costs $29/month.', 'Pro costs $29 a month, plus tax.', '$29/month'], ['$29', 'Pro costs $29 a month.', 'Pro costs $29 monthly.', '$29'], ['29 USD', 'Pro costs 29 USD.', 'Pro costs €29.', '€29'], ['29 USD', 'Pro costs 29 USD.', 'Pro costs $29.', '29 USD'], ['29 USD', 'Pro costs 29 USD.', 'Pro costs 49 USD.', '49 USD'],
    ['-10%', 'The discount is -10%.', 'The discount is -15%.', '-15%'], ['10%', 'The change is 10%.', 'The change is -10%.', '-10%'], ['-10%', 'The change is -10%.', 'The change is 10%.', '10%'], ['-$5', 'The credit is -$5.', 'The credit is $5.', '$5'],
    ['us-east-1', 'We deploy to us-east-1.', 'We deploy to eu-west-1.', ''], ['us-east-1', 'We deploy to us-east-1.', 'We deploy to us-east-1b.', ''], ['us-east-1', 'We deploy to us-east-1.', 'Deploys go to us-east-1, at night.', 'us-east-1'], ['v2.1', 'The API is v2.1.', 'The API is v2.2.', ''],
    // Something of another kind does not take its place.
    ['$29', 'Pro costs $29.', 'Pro is free for 30 days.', ''], ['30 days', 'Backups are kept for 30 days.', 'Backups cost $30.', ''], ['5 GB', 'Each user gets 5 GB.', 'Each user gets 10 GB, for up to 3 users.', '10 GB'], ['5 GB', 'Each user gets 5 GB.', 'Each user gets 500 MB.', '500 MB'], ['30', 'Backups are kept for 30 days.', 'Backups are kept for 14 days.', '14 days'], ['30 days', 'It takes 14-30 days.', 'It takes 14 days.', '14 days'],
    ['$1.50', 'A call costs $1.50.', 'A call costs $1.5, flat.', '$1.50'], ['3 seats', 'Pro has 3 seats.', 'Pro has 5 seats and 3 guests.', '5 seats'],
    // A number that is something else now says nothing of the price.
    ['$29', 'Pro costs $29.', 'Pro is free until May 29.', ''], ['$18', 'Tickets cost $18.', 'Tickets are free for anyone under 18.', ''], ['$29/month', 'Pro costs $29/month.', 'Pro is now free until May 29.', ''], ['$5', 'The plan costs $5.', 'The plan is free, up to 5.', ''], ['$10', 'Tickets cost $10.', 'Tickets cost 10 cents.', ''], ['12 days', 'The trial lasts 12 days.', 'The trial ends Dec 12.', ''],
    ['$29/month', 'Pro costs $29/month.', 'Pro costs $29 one-time.', '$29'], ['$29/month', 'Pro costs $29/month.', 'Pro costs $29 a quarter.', '$29 a quarter'], ['$29/month', 'Pro costs $29.', 'Pro costs $29, plus tax.', '$29/month'],
    ['10%', 'Daily change: 10%.', 'Daily change:-15%.', '-15%'], ['$10', 'The balance is $10.', 'The balance is $-15.', '$-15'], ['10%', 'The rate is 10%.', 'The rate is (-10%).', '-10%'], ['20%', 'The discount is 20%.', 'The discount is -20%, was 20%.', '-20%'],
    ['us-east-1', 'Use us-east-1.', 'Use prod-us-east-1.', ''], ['main', 'Use main.', 'Use release-main.', ''], ['2.4.0', 'Deploy 2.4.0.', 'Deploy 2.5.0.', '2.5.0'], ['€99', 'Pro costs €99.', 'Pro costs ¥99.', '¥99'], ['29 USD', 'It costs 29 USD.', 'It costs 29 CAD.', '29 CAD'], ['29 USD', 'It costs USD 29.', 'It costs USD 49.', 'USD 49'],
    ['3', 'We have 3 users.', 'We have 4 users and 3 employees.', '4 users'], ['30', 'Records are kept for 30 days.', 'Records are kept for 30 weeks.', '30 weeks'], ['30', 'It keeps 30 days.', 'It keeps 14 days for 30 users.', '14 days'], ['1 hour', 'Backups run every 1 hour.', 'Backups run every 1 hr.', '1 hour'], ['10 ms', 'The budget is 10 ms.', 'The budget is 10 s.', '10 s'], ['10 km', 'The road is 10 km.', 'The road is 10 m.', '10 m'],
    ['5 GB', 'Each user gets 5 GB.', 'Each user gets 5 TB and 2 GB of logs.', ''], ['30 days', 'It is kept for 30 days.', 'It is kept for 1 year and 30 days.', ''], ['1 year', 'It is kept for 1 year.', 'It is kept for 10 months, instead of 1 year.', '10 months'], ['10 GB', 'The most is 10 GB.', 'The most is 20 GB, down from 10 GB.', '20 GB'], ['120 seconds', 'It waits 120 seconds.', 'It waits 5 minutes.', '5 minutes'],
    // Said as what it is no more.
    ['Postgres', 'We use Postgres.', 'We moved from Postgres to SQLite.', ''], ['npm', 'Use npm.', 'Use pnpm, never npm.', ''], ['$29', 'Pro costs $29 a month.', 'Pro no longer costs $29 a month.', ''], ['main', 'We deploy from main.', 'We no longer deploy from main.', ''], ['main', 'We deploy from main.', 'We stopped deploying from main.', ''], ['npm', 'Use npm.', 'Use pnpm instead of npm.', ''], ['npm', 'Use npm.', "Don't use npm.", ''], ['Redis', 'We use Redis.', 'SQLite replaced Redis.', ''],
    // And what only sounds like it.
    ['main', 'We deploy from main.', 'We deploy from main, never on Fridays.', 'main'], ['main', 'We deploy from main.', 'Never on Fridays: we deploy from main.', 'main'], ['npm', 'Use npm.', 'Use npm, not yarn.', 'npm'], ['$29', 'Pro costs $29.', 'Pro costs $29, and that does not change.', '$29'], ['SQLite', 'We use SQLite.', 'We moved from Postgres to SQLite.', 'SQLite'],
    // One that never stood in the sentence is something of its own.
    ['#1256be', 'The brand colour is the blue of the logo.', 'The brand colour is the dark blue of the logo.', '#1256be'], ['$29', 'Pro costs what it did last year.', 'Pro costs what it did at launch.', '$29'],
    ['$29', 'Pro costs $29.', 'Pro costs $29.', '$29'], ['', 'Pro costs $29.', 'Pro costs $49.', ''],
  ] as const) assert.equal(valueAfter({ statement: was, value }, now), then, `${value}: ${was} -> ${now}`);
  assert.equal(valueAfter(null, 'Pro costs $49.'), '');
});

test('a change of the sentence alone names the tasks that were told the old price, and one that changes nothing about it does not', async (t) => {
  const { t3, p, get, post } = await shop(t) as any, thread = t3.add({ title: 'Checkout', projectId: 'p1', status: 'running' }, [['you', 'Go.'], ['agent', 'On it.']]).threadId;
  for (let i = 0; i < 4; i++) await p.hub.sync();
  const one = p.bank.settle({ project: KEY, kind: 'decision', subject: 'Northlight Pro', statement: 'Northlight Pro costs $29 a month.', value: '$29' }), send = (replaces: string, statement: string, more = {}) => post('bank/settle', { project: KEY, kind: 'decision', subject: 'Northlight Pro', statement, replaces, standing: replaces, ...more });
  p.bank.brief(KEY, { kind: 'agent', connectionId: 'c', name: 'x', projects: 'all', project: KEY, task: { machine: t3.environmentId, threadId: thread } }, 3300);
  const same = await send(one.id, 'Northlight Pro costs $29 a month, plus tax.');
  assert.deepEqual([same.value, (await get('learn')).ripple.length], ['$29', 0]);
  const two = await send(same.id, 'Northlight Pro costs $49 a month.');
  assert.equal(two.value, '$49');
  const [r] = (await get('learn')).ripple;
  assert.deepEqual([r.from, r.to, r.tasks.map((x: any) => [x.title, x.told])], ['$29', '$49', [['Checkout', '$29']]]);
  // Said on purpose, the value is the one that was said.
  assert.equal((await send(two.id, 'Northlight Pro costs $59 a month.', { value: '$49' })).value, '$49');
});

test('an agent that changes the sentence and says nothing of the value shows the owner the new one', async (t) => {
  const d = await door(t), { p } = d, a = await d.begin('Prices'), old = p.bank.settle({ project: KEY, kind: 'decision', subject: 'Northlight Pro', statement: 'Northlight Pro costs $29 a month.', value: '$29' });
  await a.do('bank/settle', { project: KEY, subject: 'Northlight Pro', statement: 'Northlight Pro costs $49 a month.', replaces: old.id });
  const [w] = p.db.all("SELECT * FROM agent_acts WHERE state = 'asks'"), line = JSON.stringify(w);
  assert.match(line, /Value: \$49/);
  assert.doesNotMatch(line, /Value: \$29/);
});

test('a suggestion that is accepted brings its own value, or the one its sentence has', async (t) => {
  const { p } = await shop(t) as any, F = { project: KEY, kind: 'decision', subject: 'Northlight Pro' };
  p.bank.settle({ ...F, statement: 'Northlight Pro costs $29 a month.', value: '$29' });
  const bare = p.bank.suggest({ ...F, statement: 'Northlight Pro costs $39 a month.', level: 'agent', by: 'Agent' });
  assert.equal(p.bank.settle({ ...F, statement: bare.statement, replaces: bare.id }).value, '$39');
  const own = p.bank.suggest({ ...F, statement: 'Northlight Pro costs what the new page says.', value: '$45', level: 'agent', by: 'Agent' });
  assert.equal(p.bank.settle({ ...F, statement: own.statement, replaces: own.id }).value, '$45');
});
