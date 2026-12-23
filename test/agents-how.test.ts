// The questions people ask first, and what they have to lead to. No model is asked: the search is ours.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { Guides } from '../src/how.ts';
import { door } from './agents-parts.ts';

const g = new Guides(path.join(import.meta.dirname, '..', 'docs'));
const ASKED: [string, RegExp, string | null][] = [
  ['How do I start a task?', /Start a task/, 'task/start'],
  ['how do I connect T3 Code', /Connecting T3 Code/, 't3/connect'],
  ['How do I publish a page on my website', /Publish a page/, 'site/publish'],
  ['how can I make a rule for all my agents', /Make a rule/, 'bank/settle'],
  ['how do i update TensorSquare', /New versions/, 'updates/install'],
  ['how do I go back to an older version', /Going back/, null],
  ['How do I back up?', /Backups/, 'copy/make'],
  ['how do I restore a backup', /Restoring/, null],
  ['how do i compare two models', /Run a test/, 'tests/make'],
  ['how do I make it forget something', /Forget something/, 'bank/forget'],
  ['how do I add a Grok bot', /Grok bot/, null],
  ['how do I turn on dark mode', /./, 'settings/set'],
  ['how do I set a goal in the loop', /Goals/, 'loop/aim'],
  ['how do I test an idea', /Loop/, 'loop/try'],
  ['how do I remove TensorSquare', /Undoing everything/, null],
  ['how do I open it on my phone', /phone/, null],
  ['how do I stop an agent', /./, 'task/stop'],
  ['how do I answer an agent that waits', /Answer an agent/, 'question/answer'],
  ['how do I hide what I do not use', /Hide what/, 'settings/set'],
];
test('The first questions lead to the right guide and the right action', () => {
  const wrong: string[] = [];
  for (const [q, title, act] of ASKED) {
    const r = g.find(q);
    if (!r.guides.some((x) => title.test(x.title))) wrong.push(`${q}: ${r.guides.map((x) => x.title).join(' | ')}`);
    if (act && !r.doing.some((x) => x.name === act)) wrong.push(`${q}: ${r.doing.map((x) => x.name).join(', ')}`);
  }
  assert.deepEqual(wrong, []);
  assert.deepEqual(g.find('zzzz qqqq'), { guides: [], doing: [] });
  assert.deepEqual(new Guides('/nowhere').find('How do I start a task?').guides, []);
});
test('An agent hears how, where to press, which fields, and whether it may', async (t) => {
  const d = await door(t), a = await d.begin('Asks'), r = await a.how('How do I publish a page on my website?');
  assert.match(r.text, /## Your website: Publish a page \(docs\/website.md\)/);
  assert.match(r.text, /square_do site\/publish: Publish a page.*Needs the owner’s word: the world sees it\. In the app: https:\/\/square\.example\/#site/);
  assert.ok(r.text.length < 6500, String(r.text.length));
  await d.rights({ areas: { site: 'look' } });
  assert.match((await a.how('How do I publish a page on my website?')).text, /You may not: The owner set “Your website” to look only/);
  const all = await a.how('');
  assert.match(all.text, /site\/publish/);
  assert.ok(all.text.length < 5000, String(all.text.length));
  assert.match((await d.get('how?q=how%20do%20I%20start%20a%20task')).guide.title, /Start a task/);
  assert.match((await d.get(`find?q=${encodeURIComponent('how do I start a task')}`)).how, /Start a task/);
  assert.equal((await d.get('find?q=receipt')).how, null, 'a name of a thing is no question');
});
