// `node src/demo.ts`: the whole app with a made-up company in it. Nothing here is real, nothing is kept, and nothing leaves this computer.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPairingCode } from './pairing.ts';
import { FakeT3 } from './demo/fake-t3.ts';
import { serve } from './main.ts';
import { localDay } from './settings.ts';
import type { Parts } from './square/parts.ts';
import { uncovered, vouched } from './square/numbers.ts';
import { storyWords } from './square/story.ts';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

export function fillT3(t3: FakeT3): void {
  const repo = (id: string, title: string, env = t3.environmentId) => t3.projects.push({ id, title, workspaceRoot: `/home/example/${title.toLowerCase()}`, repositoryIdentity: { canonicalKey: `example.com/northlight/${title.toLowerCase()}` }, env });
  repo('p1', 'Northlight');
  repo('p2', 'Billing');
  repo('p3', 'Studio', 'demo-server');
  t3.links = [{ environmentId: 'demo-server', label: 'Example server', status: 'reachable' }];
  const price = t3.add({ title: 'Launch page copy', projectId: 'p1', updatedAt: ago(26 * 60_000) }, [['you', 'Write the pricing part of the launch page.'], ['agent', 'I have the words. One thing is not settled: the price on the button.']]);
  t3.ask(price, [{ id: 'price', header: 'Price', question: 'Which price goes on the launch page?', options: [{ label: '$29 a month', description: 'What you settled last week' }, { label: '$24 a month', description: 'What the old page says' }], multiSelect: false }]);
  const logo = t3.add({ title: 'Thumbnails for the launch video', projectId: 'p3', providerInstanceId: 'codex', updatedAt: ago(2 * HOUR) }, [['you', 'Make three thumbnails for the launch video.'], ['agent', 'Three are ready. Pick one and I will make the other sizes.']]);
  t3.ask(logo, [{ id: 'pick', header: 'Thumbnail', question: 'Which thumbnail should I finish?', options: [{ label: 'The night window', description: 'One lit window in a dark building' }, { label: 'The receipt', description: 'A very long receipt' }, { label: 'The plain one', description: 'Just the words' }], multiSelect: false }]);
  t3.add({ title: 'Import from a spreadsheet', projectId: 'p1', updatedAt: ago(3 * 60_000) }, [['you', 'Let people import invoices from a spreadsheet.'], ['agent', 'Reading the current import first, then I will build the smallest version.']]);
  t3.add({ title: 'Overdue reminders', projectId: 'p2', providerInstanceId: 'codex', updatedAt: ago(9 * 60_000) }, [['you', 'Send one friendly reminder when an invoice is a week late.'], ['agent', 'Writing the test for the seventh day first.']]);
  const receipt = t3.add({ title: 'Fix the double receipt', projectId: 'p2', status: 'completed', providerInstanceId: 'codex', updatedAt: ago(7 * HOUR) }, [['you', 'Some customers get two receipts. Find out why and fix it.'], ['agent', 'Two receipts went out when the payment page was reloaded. My first fix was wrong: it hid the second receipt but still charged the work twice. I undid it. Now a payment has one number and a receipt is sent once for that number. 14 old cases were checked and all of them send one receipt.']]);
  t3.did(receipt.threadId, ['/home/example/billing/receipt.ts'], ['/home/example/billing/receipt.test.ts'], ['npm test', '14 passed']);
  const fast = t3.add({ title: 'Faster search', projectId: 'p1', status: 'completed', updatedAt: ago(20 * HOUR) }, [['you', 'Search feels slow with a lot of invoices.'], ['agent', 'Search took 2.4 seconds with 9,000 invoices because it read every line. It now reads an index and takes 0.1 seconds.']]);
  t3.did(fast.threadId, ['node bench.js', '2.4 s'], ['/home/example/northlight/search.ts'], ['/home/example/northlight/index.sql']);
}

export function fillSquare(p: Parts): void {
  const { db, bank, settings, learn, hear, blocks } = p, t = Date.now();
  settings.set({ ownerName: 'Example', helperAgent: 'claudeAgent', helperModel: 'example-model', nightlyCap: 20, followerGoal: 500, homeViewGoal: 1_000_000, strangerAddress: 'https://northlight.example/', strangerGoal: 'send a first invoice', voice: 'Plain. Short. A bit dry.', leftovers: false, blockTitle: 'The people who shaped Northlight' });
  for (const [key, name] of [['example.com/northlight/northlight', 'Northlight'], ['example.com/northlight/billing', 'Billing'], ['example.com/northlight/studio', 'Studio']] as const) bank.ensureProject({ key, name });
  const N = 'example.com/northlight/northlight', B = 'example.com/northlight/billing';
  bank.updateProject(N, { shareable: true });
  bank.updateProject(B, { shareable: true });
  bank.link(N, B, true);
  bank.settle({ project: N, kind: 'decision', subject: 'Launch price', statement: 'The launch price is $24 a month.', value: '$24', from: t - 24 * DAY } as any);
  bank.settle({ project: N, kind: 'decision', subject: 'Launch price', statement: 'The launch price is $29 a month.', value: '$29', exception: 'Anyone who signed up before December keeps $24.', from: t - 6 * DAY } as any);
  const ask = bank.settle({ project: N, kind: 'rule', subject: 'Writing to customers', statement: 'Never email a customer without my OK.' });
  bank.settle({ project: N, kind: 'promise', subject: 'Spreadsheet import', statement: 'Three people were told the spreadsheet import comes before the new year.', due: t + 1.5 * DAY });
  bank.settle({ project: B, kind: 'decision', subject: 'Backup time', statement: 'Backups are kept for 30 days.', value: '30 days', from: t - 40 * DAY } as any);
  bank.suggest({ project: B, kind: 'decision', subject: 'Backup time', statement: 'Backups are kept for 14 days.', value: '14 days', level: 'agent', by: 'Codex', asks: ['How long can we go back?', 'When are old copies deleted?'] } as any);
  bank.settle({ project: 'general', kind: 'lesson', subject: 'Opening line', statement: 'Start with what went wrong. People stay for the fix.' });

  // Posts that went up, with what everyone guessed before.
  const posted: [string, string, string, number, number, Record<string, number>][] = [
    ['Two receipts', 'post', 'A customer got two receipts for one payment.\n\nThe first fix my agent made was wrong. It hid the second receipt and left the bug.', 2, 0, { You: 400, 'The writer': 650, 'Example bot': 520 }],
    ['Search in 0.1 seconds', 'post', 'Search took 2.4 seconds. Now it takes 0.1.\n\nIt was reading every line of every invoice.', 5, 910, { You: 1500, 'The writer': 700, 'Example bot': 850 }],
    ['The long receipt', 'video', 'I let an agent design a receipt. It had opinions.', 8, 2300, { You: 800, 'The writer': 1200, 'Example bot': 1900 }],
    ['Why one price', 'post', 'One price. No tiers. Here is why.', 11, 240, { You: 1100, 'The writer': 500, 'Example bot': 310 }],
    ['What I deleted', 'post', 'I deleted 3 features this week and nobody wrote in.', 15, 640, { You: 1500, 'The writer': 800, 'Example bot': 600 }],
    ['Seven days late', 'video', '7 days late. One friendly reminder. That is the whole feature.', 19, 1750, { You: 1000, 'The writer': 900, 'Example bot': 1300 }],
    ['A small list', 'post', 'What I shipped this week.', 23, 180, { You: 600, 'The writer': 420, 'Example bot': 220 }],
  ];
  posted.forEach(([title, kind, text, days, views, guesses], i) => {
    const pid = `piece_demo${i}`, at = t - days * DAY, cid = `call_demo${i}`, done = views > 0;
    db.run(`INSERT INTO pieces(id, kind, title, status, body, sources, created_at, updated_at, posted_at, posted_url) VALUES(?,?,?,'posted',?,?,?,?,?,?)`, pid, kind, title, JSON.stringify({ text, ...(kind === 'video' ? { script: text, beats: [{ act: 'walk', line: 'Example', small: '', text: '', secs: 3 }, { act: 'happy', line: 'Example', small: '', text: '', secs: 3 }] } : {}) }), JSON.stringify(vouched(uncovered(text, []))), at, at, at, `https://x.com/example/status/10000000${i}`);
    db.run(`INSERT INTO calls(id, what, unit, family, ref, closes_at, status, result, closed_at, created_at) VALUES(?,?,'views',?,?,?,?,?,?,?)`, cid, title, kind, `piece:${pid}`, at + 2 * DAY, done ? 'closed' : 'open', done ? views : null, done ? at + 2 * DAY : null, at);
    for (const [who, v] of Object.entries(guesses)) db.run('INSERT INTO guesses(call_id, actor, who, value, because, at) VALUES(?,?,?,?,?,?)', cid, who === 'You' ? 'owner' : who === 'The writer' ? 'writer' : 'conn:example', who, v, who === 'You' ? null : 'Example reason.', at);
    if (done) db.run(`INSERT INTO measures(piece, name, value, at, source) VALUES(?,'views',?,?,'Example bot')`, pid, views, at + 2 * DAY);
  });
  learn.create({ what: 'Sign-ups in the first week after launch', unit: 'sign-ups', closesAt: t + 9 * DAY, family: 'launch', mine: 40, because: 'Eleven people asked me when it opens.' });
  for (let i = 12; i >= 0; i--) {
    db.run(`INSERT INTO measures(piece, name, value, at, source) VALUES(NULL,'verified_followers',?,?,'Example bot')`, Math.round(212 + (12 - i) * 6.5 + (i % 3) * 2), t - i * 7 * DAY);
    db.run(`INSERT INTO measures(piece, name, value, at, source) VALUES(NULL,'home_views',?,?,'Example bot')`, Math.round(48_000 + (12 - i) * 5200), t - i * 7 * DAY);
  }

  const h = (o: Record<string, unknown>, hours: number) => hear.add({ platform: 'x', at: t - hours * HOUR, ...o }, 'Example bot').id;
  const r1 = h({ kind: 'request', handle: 'example_mika', topic: 'spreadsheet import', text: 'Would switch today if I could bring my invoices over from a spreadsheet.', url: 'https://x.com/example_mika/status/2000001' }, 5);
  h({ kind: 'request', handle: 'example_ren', topic: 'spreadsheet import', text: 'Is there a way to import? I have about 300 rows.', url: 'https://x.com/example_ren/status/2000002' }, 9);
  h({ kind: 'question', handle: 'example_sol', text: 'What happens to my invoices if I stop paying?', url: 'https://x.com/example_sol/status/2000003' }, 3);
  h({ kind: 'reply', handle: 'example_ida', text: 'The double receipt story made my day. We had the same bug for a year.', url: 'https://x.com/example_ida/status/2000004' }, 6);
  h({ kind: 'conversation', handle: 'example_tov', text: 'Freelancers: what is the most annoying thing about invoicing? For me it is chasing people.', url: 'https://x.com/example_tov/status/2000005' }, 11);
  const people: [string, string][] = [['example_ida', 'Told me about the same bug'], ['example_mika', 'Asked for spreadsheet import'], ['example_sol', 'Asked what happens when you leave'], ['example_oki', 'Voted for faster search'], ['example_june', 'Found the first typo'], ['example_paz', 'Sent the longest receipt'], ['example_lio', 'Voted for one price'], ['example_wren', 'Tested the reminders'], ['example_teo', 'Asked for dark mode'], ['example_nia', 'Drew the first sketch'], ['example_bo', 'Broke the import'], ['example_kay', 'Voted for one price']];
  for (const [handle, why] of people) blocks.add({ handle, why, consent: 'Example: said yes in a reply', heard: handle === 'example_mika' ? r1 : undefined });
  db.run(`UPDATE blocks SET state = 'done', done_at = ? WHERE n IN (1, 4, 7, 8, 12)`, t - DAY);

  const vote = [{ label: 'Faster search', task: 'Make search faster.' }, { label: 'Dark mode', task: 'Add a dark mode.' }];
  const beats = [{ act: 'walk', line: 'Two receipts. One sale.', small: '', text: '', secs: 3 }, { act: 'build', line: 'My agent built the obvious fix.', small: '', text: 'FIX', secs: 3.5 }, { act: 'wrong', line: 'It was wrong.', small: '', text: 'Sent twice', secs: 3 }, { act: 'rewind', line: 'So it undid all of it.', small: '', text: '', secs: 2.5 }, { act: 'happy', line: 'One receipt. Every time.', small: '14 old cases checked', text: '', secs: 3 }, { act: 'vote', line: 'What should it fix next?', small: '', text: '', secs: 5 }];
  db.run(`INSERT INTO episodes(id, n, title, beats, options, facts, status, posted_url, posted_at, votes, votes_at, created_at) VALUES('ep_demo1',1,'The obvious fix',?,?,?,'posted','https://x.com/example/status/3000001',?,?,?,?)`, JSON.stringify(beats), JSON.stringify(vote), JSON.stringify({ list: vouched(uncovered(storyWords(beats as any), [])).map(({ claim, ...x }) => ({ shows: claim, ...x })) }), t - 2 * DAY, JSON.stringify({ a: 61, b: 38, names_a: ['example_oki'], names_b: [], source: 'Example bot' }), t - 3 * HOUR, t - 2 * DAY);
  db.run(`INSERT INTO visits(id, address, goal, status, report, at) VALUES('visit_demo','https://northlight.example/','send a first invoice','done',?,?)`, JSON.stringify({ ten_seconds: 'An invoicing app for people who work alone.', gave_up: 'At the price. It did not say what happens after the free month.', steps_done: 3, steps_total: 5, problems: [{ what: 'The page never says what happens after the free month.', page: 'https://northlight.example/', quote: 'Free for 30 days', fix: 'Add one line under the button: then $29 a month, stop any time.', checked: 'found on the page' }, { what: 'There is no picture of a finished invoice.', page: 'https://northlight.example/', quote: '', fix: 'Show one above the button.', checked: 'nothing quoted' }], good: 'The first sentence says exactly what it does.', rival: 'Let people see a finished invoice before they type an email address.' }), t - 30 * HOUR);
  // The Loop, with one idea at every step of the way round.
  const [laptop, H] = [db.get('SELECT id FROM machines')!.id as string, HOUR];
  const aim = (aid: string, kind: string, title: string, look: string, looked: number, project: string | null, open = 1) => db.run('INSERT INTO aims(id, kind, title, look, machine, t3_project, repo, project, open, looked_at, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', aid, kind, title, look, project && laptop, project, project && 'northlight/northlight', project ? N : 'general', open, t - looked * H, t - 40 * DAY);
  aim('aim_demo1', 'build', 'Make sending an invoice take less work', 'What people complain about in other invoicing apps, and small things that save steps.', 5, 'p1', 0);
  aim('aim_demo2', 'reach', 'Reach more people who work alone', 'How small accounts grew on X with work they really did. Not growth hacks.', 29, null);
  aim('aim_demo3', 'saved', 'Use what I save', '', 53, 'p1');
  const find = (fid: string, who: string, text: string, state: string, hours: number, why = '', by = 'Example bot') => db.run('INSERT INTO finds(id, source, url, who, mine, text, by, state, at, dedupe, why, look, read_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', `find_demo${fid}`, 'x', `https://x.com/${who}/status/40000${fid}`, who, +(by === 'You'), text, by, state, t - hours * H, fid, why || null, state === 'new' ? null : 'look_demo1', state === 'new' ? null : t - 5 * H);
  find('1', 'example_yuki', 'I send the same invoice every month and still fill in all of it. Every single time.', 'used', 9);
  find('2', 'example_dev', 'We cut our form from 11 fields to 4 and twice as many people finished it.', 'new', 2);
  find('3', 'example_pia', 'Posts that start with the mistake get read to the end. Posts that start with the win do not.', 'used', 30);
  find('4', 'example_lou', '', 'new', 3, '', 'You');
  find('5', 'example_ola', 'My clients ask what is on the bill. Now the bill says it in their own words and nobody asks.', 'new', 1);
  ([['6', 'example_max', '10 prompts that will change your life. Number 7 is wild.', 'No example and no numbers.'], ['7', 'example_shop', 'Our invoicing suite is 40 percent off until Friday.', 'An advert for a tool you do not use.'], ['8', 'example_kim', 'Raised our round today. Humbled and grateful.', 'It fits none of your goals.'], ['9', 'example_max', 'Why your morning routine decides your revenue. A thread.', 'A claim without anything behind it.'], ['10', 'example_uma', 'We made our invoices bilingual and it took us a month.', 'You turned down a second language for now.'], ['11', 'example_jo', 'Good design is honest.', 'True, and nothing to do with it.'], ['12', 'example_ade', 'Four fields are enough for a first invoice.', 'The same as an idea you have already.']] as const).forEach(([n, who, text, why], i) => find(n, who, text, 'none', 9 + i * 2, why));
  const idea = (n: number, o: Record<string, string | number | null>, src: [string, string | null, string]) => {
    const v: Record<string, string | number | null> = { id: `idea_demo${n}`, mark: `0000000${n.toString(16)}`, aim: 'aim_demo1', kind: 'build', effort: 'small', hopes: 'Fewer people give up halfway.', on_machine: laptop, on_project: 'p1', project: o.kind ? 'general' : N, repo: o.kind ? null : 'northlight/northlight', evidence: JSON.stringify([{ ref: '', url: src[1], source: src[0], quote: src[2], checked: src[1]?.includes('x.com') ? 'found in what was brought in' : 'found on the page' }]), since: t - 5 * H, look: ['found', 'queued'].includes(String(o.state)) ? 'look_demo1' : 'look_demo2', picked: ['queued', 'building', 'shipped', 'told', 'done'].includes(String(o.state)) ? 1 : null, ...o };
    db.run(`INSERT INTO ideas(${Object.keys(v).join(', ')}) VALUES(${Object.keys(v).map(() => '?').join(',')})`, ...Object.values(v));
  }, tried = (summary: string, before: number, after: number, unit: string, better = 'lower') => JSON.stringify({ worked: 'yes', summary, before, after, unit, better, how: 'The same ten made-up invoices, counted before and after.', branch: 'try/example', risk: 'It was tried with ten invoices, not with thousands.' });
  const yuki: [string, string, string] = ['@example_yuki', 'https://x.com/example_yuki/status/400001', 'I send the same invoice every month and still fill in all of it.'], pia: [string, string, string] = ['@example_pia', 'https://x.com/example_pia/status/400003', 'Posts that start with the mistake get read to the end.'], forms: [string, string, string] = ['forms.example', 'https://forms.example/eleven-to-four', 'We removed seven fields and twice as many people finished.'], tips: [string, string, string] = ['growthtips.example', 'https://growthtips.example/ten-hooks', 'Ten hooks that always work'];
  idea(1, { title: 'Send last month\'s invoice again', what: 'One button on a client: the same invoice, with this month\'s date. You look it over and send it.', why: 'Most people here bill the same clients every month.', state: 'ready', trial: tried('A client page now has "Same as last time". It fills in everything and waits for your OK.', 9, 2, 'steps to send a repeat invoice'), created_at: t - 6 * H, tried_at: t - 5 * H }, yuki);
  idea(2, { title: 'Ask for four fields, not eleven', what: 'The first invoice asks only who, what, how much and when. The rest moves behind "Add more".', why: 'New people stop halfway through the first one.', state: 'ready', trial: tried('The first invoice shows four fields. Seven more are one tap away.', 74, 31, 'seconds to fill in a first invoice'), created_at: t - 6 * H, tried_at: t - 4 * H }, forms);
  idea(3, { title: 'Answer three questions before you post', what: 'For seven days, reply to three people who asked about invoicing before you post anything of your own.', why: 'Small accounts are found in replies first.', hopes: 'About ten more followers than a usual week.', kind: 'habit', aim: 'aim_demo2', state: 'found', rec: 1, trial: JSON.stringify({ counted: 'verified_followers' }), on_machine: null, on_project: null, look: 'look_demo3', created_at: t - 29 * H, tried_at: null }, pia);
  idea(4, { title: 'Warn before a price that is old', what: 'If you raised a price, a copied invoice says so before you send it.', why: 'A copied invoice can bill last year\'s price.', state: 'found', rec: 1, created_at: t - 5 * H }, yuki);
  idea(5, { title: 'Reminders that sound like you', what: 'A late reminder uses the words of your own last email to that client.', why: 'People do not send reminders that sound like a bank.', state: 'building', trial: tried('Reminders now start from your last email to that client.', 2, 7, 'of 10 reminders people would send unchanged', 'higher'), created_at: t - 4 * DAY, tried_at: t - 4 * DAY, decided_at: t - 3 * DAY, pr: 41, public: 1, again: JSON.stringify({ said: 'held', before: 2, after: 6 }) }, forms);
  idea(6, { title: 'Search that forgives typos', what: 'A name with one wrong letter still finds the client.', why: 'Half of all searches that find nothing are a typo.', state: 'shipped', trial: tried('One wrong letter no longer hides a client.', 3, 9, 'of 10 misspelled names found', 'higher'), created_at: t - 9 * DAY, tried_at: t - 9 * DAY, decided_at: t - 8 * DAY, shipped_at: t - 20 * H, pr: 38, public: 1, again: JSON.stringify({ said: 'held', before: 3, after: 9 }) }, forms);
  idea(7, { title: 'Start with the mistake', what: 'A post about the double receipt that opens with the wrong fix.', why: 'It gets read to the end.', kind: 'words', format: 'post', aim: 'aim_demo2', state: 'told', trial: JSON.stringify({ worked: 'yes' }), created_at: t - 5 * DAY, tried_at: t - 5 * DAY, decided_at: t - 3 * DAY, shipped_at: t - 2 * DAY, told_at: t - 2 * DAY, piece: 'piece_demo0' }, pia);
  idea(8, { title: 'An index for search', what: 'Search reads an index, not every line.', why: 'People with many invoices waited.', state: 'done', worth: 1, trial: tried('Search answers at once.', 2.4, 0.1, 'seconds to search 9,000 invoices'), created_at: t - 12 * DAY, tried_at: t - 12 * DAY, decided_at: t - 11 * DAY, shipped_at: t - 6 * DAY, told_at: t - 5 * DAY, done_at: t - DAY, piece: 'piece_demo1', pr: 33 }, ['sqlite.example', 'https://sqlite.example/fts', 'reads an index instead of every row']);
  idea(9, { title: 'One reminder, seven days late', what: 'One friendly reminder. Not three.', why: 'Three felt rude.', state: 'done', worth: 1, trial: tried('One reminder goes out on the seventh day.', 3, 1, 'messages a late client gets'), created_at: t - 26 * DAY, decided_at: t - 25 * DAY, shipped_at: t - 21 * DAY, told_at: t - 19 * DAY, done_at: t - 6 * DAY, piece: 'piece_demo5', pr: 31 }, yuki);
  idea(10, { title: 'A post a day for thirty days', what: 'Post every day, whatever there is to say.', why: 'More posts, more chances.', kind: 'habit', aim: 'aim_demo2', state: 'no', said: 'Not me', decided_at: t - 9 * DAY, created_at: t - 10 * DAY }, tips);
  idea(11, { title: 'Guess the due date from the client', what: 'The app fills in when each client usually pays.', why: 'Nobody likes picking a date.', state: 'no', trial: JSON.stringify({ worked: 'no', summary: 'It guessed right for four clients of ten. Picking a date is quicker than correcting it.', before: 4, after: 4.5, unit: 'seconds to set a due date', better: 'lower' }), decided_at: t - 7 * DAY, created_at: t - 8 * DAY }, tips);
  const sol: [string, string, string] = ['@example_sol', 'https://x.com/example_sol/status/400013', 'Half my late payers pay the same hour I remind them.'], noa: [string, string, string] = ['@example_noa', 'https://x.com/example_noa/status/400014', 'I lose ten minutes a week looking up which client pays in which currency.'], teo: [string, string, string] = ['@example_teo', 'https://x.com/example_teo/status/400015', 'Everyone shows what their agent did right. Show me the undo.'];
  idea(12, { title: 'Remember which money a client pays in', what: 'A new invoice starts in the currency of that client\'s last one.', why: 'People who bill abroad pick it by hand every time.', state: 'found', rec: 1, created_at: t - 5 * H + 1 }, noa);
  idea(13, { title: 'Send the reminder by itself', what: 'A late client gets the friendly reminder without you pressing anything.', why: 'Reminders that go out on time get paid sooner.', state: 'found', against: ask.id, created_at: t - 5 * H + 2 }, sol);
  idea(14, { title: 'Show what you undid this week', what: 'A post that opens with the fix you threw away, and the one line that replaced it.', why: 'People stay for what went wrong.', kind: 'words', format: 'post', aim: 'aim_demo2', state: 'found', rec: 1, created_at: t - 5 * H + 3 }, teo);
  idea(15, { title: 'Show the total while you type', what: 'The sum changes with every line, before you save.', why: 'People open the preview only to see the total.', state: 'queued', rec: 1, queued_at: t - 4 * H, queued_by: 'You', ord: 1, created_at: t - 30 * H }, noa);
  idea(16, { title: 'Pay with one tap on a phone', what: 'The payment page opens the wallet the phone already has.', why: 'Clients read the bill on their phone and pay it later, or never.', state: 'queued', queued_at: t - 3 * H, queued_by: 'You', ord: 2, created_at: t - 30 * H }, sol);
  // The diary: what each sort and each look brought, whether or not anything came of it.
  const look = (n: number, aid: string | null, goal: string, hours: number, read: number, findings: Record<string, unknown>[], made: number[], note: string, skipped: string) => db.run('INSERT INTO looks(id, aim, goal, at, night, read, findings, made, note, skipped) VALUES(?,?,?,?,1,?,?,?,?,?)', `look_demo${n}`, aid, goal, t - hours * H, read, JSON.stringify(findings), JSON.stringify(made.map((x) => `idea_demo${x}`)), note, skipped);
  const said = ([source, url, quote]: [string, string, string], says: string, means: string, goal: string, rec = false, idea = '') => ({ says, means, ref: '', url, source, quote, goal, project: goal === 'aim_demo2' ? 'general' : N, rec, checked: url.includes('x.com') ? 'found in what was brought in' : 'found on the page', ...(idea ? { idea } : {}) });
  look(1, null, 'What you brought in', 5, 14, [said(yuki, 'Someone who bills the same client every month still types all of it again.', 'Most of your clients are billed every month.', 'aim_demo1', true, 'idea_demo1'), said(['@example_ren', 'https://x.com/example_ren/status/400016', 'My accountant wants one file a month, not forty.'], 'An accountant of one of your readers wants one file a month, not forty.', 'You send one file for each invoice today.', 'aim_demo1')], [4, 12, 13, 14], '', 'Two posts sold a course, so they were left out.');
  look(2, 'aim_demo1', 'Make sending an invoice take less work', 4.8, 0, [said(forms, 'A company took seven of eleven fields out of its form. By its own count, twice as many people finished it.', 'Your first invoice asks eleven things too.', 'aim_demo1', true, 'idea_demo2'), said(['pay.example', 'https://pay.example/when-to-remind', 'Reminders sent on a Tuesday were paid four days sooner'], 'One shop counted that reminders sent on a Tuesday were paid four days sooner. Sixty invoices, so it may be chance.', 'Yours go out on the seventh day, whatever day that is.', 'aim_demo1', true)], [2], 'Read 14 pages.', 'Stayed away from growthtips.example, because two things from there came to nothing.');
  look(3, 'aim_demo2', 'Reach more people who work alone', 29, 0, [said(pia, 'Posts that open with the mistake get read to the end, says someone who posts every day.', 'Your own best post did open with a mistake.', 'aim_demo2')], [3], 'Read 9 pages.', '');
  look(4, null, 'What you brought in', 53, 3, [], [], '', 'Three posts, and all of them sold a course.');

  // Two made-up models that ran against each other, and days that they guessed.
  settings.set({ contenders: [{ name: 'Alder 5', agent: 'claudeAgent', model: 'example-model' }, { name: 'Birch 7', agent: 'codex', model: 'example-model' }] });
  const run = (letter: string, turn: number, name: string, agent: string, min: number, tokens: number | null) => ({ letter, turn, name, agent, model: 'example-model', state: 'done', thread: null, link: null, from: t - 9 * HOUR + turn * 60 * 60_000, to: t - 9 * HOUR + turn * 60 * 60_000 + min * 60_000, tokens, ran: 'example-model' });
  db.run(`INSERT INTO model_tests(id, title, question, prompt, minutes, runs, words, media, state, started_at, created_at, updated_at) VALUES('test_demo1',?,?,?,60,?,?,?,'ready',?,?,?)`, 'A clock made of words', 'Which clock would you hang on your wall?', 'Make one web page: a clock that says the time in words. No numbers anywhere. It must be readable from across a room, by day and by night.',
    JSON.stringify([run('A', 1, 'Birch 7', 'codex', 24, null), run('B', 0, 'Alder 5', 'claudeAgent', 38, 41_200)]),
    JSON.stringify({ A: { summary: 'Six lines of letters fill the page, and the words that tell the time light up. It changes every five minutes.', wrong: ['Between five to and five past, two lines light up at once.'] }, B: { summary: 'One sentence in the middle of the page, set very large. It changes every minute, and goes dark after sunset.', wrong: ['On a phone the longest sentence runs off the screen.', 'It says “midday” at midnight.'] }, sources: [] }),
    JSON.stringify([{ on: 'A', type: 'text', value: 'IT IS TWENTY FIVE PAST THREE', alt: 'The lit words at 3:25' }, { on: 'B', type: 'text', value: 'It is almost half past three.', alt: 'The sentence at 3:28' }]), t - 9 * HOUR, t - 10 * HOUR, t - 7 * HOUR);
  const D = Math.floor(t / DAY), guessed = (cid: string, list: [string, string, number, string][]) => list.forEach(([actor, who, v, because], i) => db.run('INSERT INTO guesses(call_id, actor, who, value, because, at) VALUES(?,?,?,?,?,?)', cid, actor, who, v, because, t - 6 * DAY + i * 60_000));
  db.run(`INSERT INTO calls(id, what, unit, family, closes_at, status, shown, created_at) VALUES('call_demo_day','The next Alder model','date','releases',?,'open',1,?)`, t + 50 * DAY, t - 6 * DAY);
  guessed('call_demo_day', [['owner', 'You', D + 24, 'They like to ship before a holiday.'], ['model:alder', 'Alder', D + 47, 'The last three came about ten weeks apart.'], ['model:birch', 'Birch', D + 33, 'A preview usually comes a month before.']]);
  db.run(`INSERT INTO calls(id, what, unit, family, closes_at, status, result, closed_at, shown, created_at) VALUES('call_demo_day0','Birch 7','date','releases',?,'closed',?,?,1,?)`, t - 5 * DAY, D - 12, t - 12 * DAY, t - 60 * DAY);
  guessed('call_demo_day0', [['owner', 'You', D - 21, 'Example reason.'], ['model:alder', 'Alder', D - 14, 'Example reason.'], ['model:birch', 'Birch', D - 30, 'Example reason.']]);

  // GitHub, for the same made-up company. Nothing is asked of the real one.
  const R = 'northlight/northlight', gh = (n: number, kind: string, title: string, o: Record<string, string | number | null> = {}) => {
    const v: Record<string, string | number | null> = { repo: R, n, kind, title, who: 'northlight', mine: 1, state: 'open', created_at: t - 5 * DAY, updated_at: t - DAY, ...o };
    db.run(`INSERT INTO gh_items(${Object.keys(v).join(', ')}) VALUES(${Object.keys(v).map(() => '?').join(',')})`, ...Object.values(v));
  };
  db.run('INSERT INTO repos(id, open, seen_at, about, read_at, next_at, created_at) VALUES(?,1,?,?,?,?,?)', R, t - 2 * DAY, JSON.stringify({ name: R, private: false, stars: 164, forks: 9, watchers: 12, open: 7, what: 'Invoices for people who work alone.', visitors: 412, views: 968, clones: 37, from: [{ name: 'x.com', n: 231 }, { name: 'Google', n: 74 }, { name: 'github.com', n: 38 }] }), t - 12 * 60_000, t + DAY, t - 60 * DAY);
  const near = [2, 5, 8, 19, 40].map((x) => new Date(t - x * DAY).toISOString().slice(0, 10));
  for (let i = 89; i >= 0; i--) {
    const day = new Date(t - i * DAY).toISOString().slice(0, 10), k = near.findIndex((x) => x >= day && Math.abs(Date.parse(x) - Date.parse(day)) < 1 || (Date.parse(day) - Date.parse(x) > 0 && Date.parse(day) - Date.parse(x) < 2.5 * DAY)), n = (i * 7) % 5 === 0 ? 1 : 0;
    db.run('INSERT INTO gh_days(repo, day, stars, views, visitors) VALUES(?,?,?,?,?)', R, day, k < 0 ? n : [4, 6, 11, 8, 5][k]! - Math.round((Date.parse(day) - Date.parse(near[k]!)) / DAY) * 2 + n, i < 14 ? 40 + ((i * 37) % 60) : null, i < 14 ? 18 + ((i * 23) % 30) : null);
  }
  db.run('INSERT INTO gh_releases(repo, tag, title, at) VALUES(?,?,?,?),(?,?,?,?)', R, 'v1.4', 'Northlight 1.4: one receipt', t - 19 * DAY, R, 'v1.3', 'Northlight 1.3: faster search', t - 40 * DAY);
  gh(44, 'issue', 'Import invoices from a spreadsheet', { who: 'example_mika', mine: 0, comments: 9, reactions: 14, labels: '["planned"]', created_at: t - 21 * DAY });
  gh(43, 'issue', 'Total is wrong when a line has a discount', { who: 'example_sol', mine: 0, comments: 3, reactions: 2, labels: '["bug"]', created_at: t - 26 * H });
  gh(39, 'issue', 'Dark mode', { who: 'example_teo', mine: 0, comments: 6, reactions: 11, labels: '["later"]', created_at: t - 33 * DAY });
  gh(36, 'issue', 'Let two people share one account', { who: 'example_ren', mine: 0, comments: 2, reactions: 3, created_at: t - 40 * DAY });
  gh(42, 'pr', 'Say when a price changed', { checks: 'failed', created_at: t - 2 * DAY });
  gh(41, 'pr', 'Reminders that sound like you', { checks: 'passed', mark: '00000005', created_at: t - 2.4 * DAY });
  gh(37, 'pr', 'Translate the invoice to Dutch', { who: 'example_wren', mine: 0, checks: 'passed', created_at: t - 8 * DAY });
  gh(38, 'pr', 'Search that forgives typos', { state: 'closed', mark: '00000006', created_at: t - 4 * DAY, closed_at: t - 20 * H, merged_at: t - 20 * H });
  ([[35, 'One number for each payment', 7, 3], [33, 'An index for search', 6, 5], [31, 'Send one friendly reminder', 21, 4], [28, 'Say what happens after the free month', 30, 1], [26, 'Bigger buttons on a phone', 37, 2]] as const).forEach(([n, title, days, took]) => gh(n, 'pr', title, { state: 'closed', created_at: t - (days + took) * DAY, closed_at: t - days * DAY, merged_at: t - days * DAY }));
  for (const [w, used] of [[1, 62], [2, 7], [3, 60], [4, 83]] as const) db.run(`INSERT INTO plan_readings VALUES('Codex',10080,?,?,?,'Example data')`, 100 - (w === 1 ? 38 : w === 2 ? 93 : w === 3 ? 40 : 17), t - w * 7 * DAY + 3 * DAY, t - w * 7 * DAY + 2.9 * DAY) && used;
  db.run(`INSERT INTO plan_readings VALUES('Codex',10080,41,?,?,'Example data')`, t + 3 * DAY, t - HOUR);
  p.leftovers.wish('Compare how five invoicing apps explain their price on the first screen.');
  p.leftovers.wish('Read our help pages as a new customer and list every word they would not know.');
  p.marks.set(`ask:demo`, JSON.stringify({ question: 'Do reminders go out on Sundays too?', by: 'Codex', project: B, at: t }));
  db.run(`INSERT INTO five(id, day, ord, kind, text, why, project, share, state, answer, became, at) VALUES('five_demo',?,0,'story','What was the hard part of the receipt bug?','Your words become the start of a post or video','${B}',1,'answered','Admitting that the first fix only hid it. The agent was proud of it. So was I, for about an hour.','[{"what":"Kept in TensorBank","ok":true}]',?)`, localDay(t - DAY, settings.get('timeZone')).day, t - DAY);
}

export async function demo(port = 7790): Promise<{ url: string; stop: () => Promise<void>; t3: FakeT3; parts: Parts }> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tensorsquare-demo-')), t3 = await new FakeT3().start();
  fillT3(t3);
  process.env.CODEX_HOME = path.join(dataDir, 'none');
  const s = await serve({
    dataDir, port, botPort: 0, demo: true,
    prepare: (p) => {
      (p as any).secrets.set('t3', [{ id: t3.environmentId, base: t3.base, token: t3.token, expiresAt: Date.now() + 30 * DAY }]);
      p.db.run(`INSERT INTO machines(id, label, status, last_ok) VALUES(?, 'Example laptop', 'ok', ?)`, t3.environmentId, Date.now());
      fillSquare(p);
      p.loop.gather();
    },
  });
  s.parts.hub.watchers = 1;
  await s.parts.hub.sync();
  // An old price an agent was given before it changed, so the ripple has something true to show.
  const old = (s.parts.bank.facts({ includeOld: true }) as any[]).find((f) => f.value === '$24'), task = s.parts.db.get(`SELECT machine, thread_id FROM tasks WHERE title = 'Launch page copy'`);
  if (old && task) s.parts.bank.search('launch price', { projects: [old.project], asOf: Date.now() - 10 * DAY, caller: { kind: 'agent', connectionId: 'demo', name: 'Claude Code', projects: 'all', project: old.project, task: { machine: task.machine, threadId: task.thread_id } } });
  // Three drafts to choose from, made the same way real ones are.
  t3.work = 0;
  for (const kind of ['post', 'video', 'graphic'] as const) await s.parts.share.make(kind, { count: kind === 'post' ? 2 : 1 });
  await s.parts.night.make();
  await s.parts.hub.sync();
  t3.work = 14;
  // An agent that did two things here, and wants a third that is not its to decide.
  const at = s.parts.db.get(`SELECT machine, thread_id, project FROM tasks WHERE title = 'Launch page copy'`), agent = s.parts.connections.create({ name: 'Claude Code', kind: 'agent', projects: 'all' });
  if (at) {
    const c = { kind: 'agent' as const, connectionId: agent.id, name: 'Claude Code', projects: 'all' as const, project: at.project as string, task: { machine: at.machine as string, threadId: at.thread_id as string } };
    await s.agents.do({ action: 'learn/account', with: { name: 'subscribers', value: 84 } }, c);
    await s.agents.do({ action: 'wish/add', with: { text: 'Collect ten first screens of invoicing apps that say their price at once.' } }, c);
    await s.agents.do({ action: 'bank/settle', with: { project: at.project, kind: 'rule', subject: 'Launch page', statement: 'The launch page names the price in its first line.' } }, c);
  }
  s.parts.db.run('UPDATE questions SET first_at = ? WHERE thread_id IN (SELECT thread_id FROM tasks WHERE title = ?)', Date.now() - 26 * 60_000, 'Launch page copy');
  s.parts.db.run('UPDATE questions SET first_at = ? WHERE thread_id IN (SELECT thread_id FROM tasks WHERE title = ?)', Date.now() - 2 * HOUR, 'Thumbnails for the launch video');
  s.parts.learn.settleDue();
  s.parts.hub.start();
  const { code } = createPairingCode(s.parts.db);
  return { url: `http://127.0.0.1:${s.port}/#pair=${code}`, t3, parts: s.parts, stop: async () => {
    await s.stop();
    t3.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  } };
}

/** Someone who came in over SSH sits at another computer, where 127.0.0.1 is that computer. One line in a second window brings the address there. */
const overSsh = (port: string) => {
  const at = process.env.SSH_CONNECTION?.split(' ')[2];
  return at ? `You are on another computer, so first run this there, in a second window, and leave it open:\nssh -L ${port}:127.0.0.1:${port} ${os.userInfo().username}@${at}\n\n` : '';
};
if (process.argv[1] && import.meta.filename === fs.realpathSync(process.argv[1])) {
  const d = await demo(Number(process.env.TS_PORT || 7790));
  console.log(`\nTensorSquare with example data. Nothing in it is real.\n\n${overSsh(new URL(d.url).port)}Open this in your browser:\n${d.url}\n\nPress Ctrl C to stop. Everything in it is then deleted.\n`);
  if (process.argv.includes('--open')) {
    const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', d.url]] as const : process.platform === 'darwin' ? ['open', [d.url]] as const : ['xdg-open', [d.url]] as const;
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
  }
  const end = () => void d.stop().then(() => process.exit(0));
  process.on('SIGINT', end);
  process.on('SIGTERM', end);
  process.on('SIGHUP', end); // the window was closed
}
