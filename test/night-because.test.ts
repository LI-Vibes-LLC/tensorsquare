import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KEY, shop } from './square-parts.ts';
import { bankTools } from '../src/mcp.ts';
import { asText } from '../src/bank/text-out.ts';

test('A decision keeps its reason: it goes along with a lookup, with the first words when there is room, and into the text file', async (t) => {
  const { p, post } = await shop(t) as any, bank = p.bank, look = (query: string) => { const s = bankTools(bank).find((x) => x.name === 'memory_search')!; return s.say!(s.run({ query }, { kind: 'agent', connectionId: 'c', name: 'x', projects: 'all', project: KEY, task: null })); };
  assert.equal((await post('bank/settle', { project: KEY, kind: 'decision', subject: 'Password hashing', statement: 'Passwords are hashed with bcrypt.', because: 'md5 was looked at and is broken by tables of known hashes', standing: null })).status, 200);
  assert.match(look('password hashing'), /bcrypt\. Because: md5 was looked at/);
  assert.match(bank.brief(KEY, undefined, 3300), /- Decision: Passwords are hashed with bcrypt\. Because: md5/);
  assert.match(asText(bank), /Because: md5/);
  for (let i = 0; i < 40; i++) bank.settle({ project: KEY, kind: 'decision', subject: `Thing ${i} of many`, statement: `Thing number ${i} is done in its own way and in no other.`, because: 'We tried two other ways and both of them were slower in the end, by a lot.' });
  const b = bank.brief(KEY, undefined, 3300);
  assert.ok(b.length <= 3300 && b.includes('Thing number 39') && b.includes('Password hashing') || b.includes('bcrypt'), 'nothing is left out for a reason');
  // The next decision on the subject has a reason of its own, or none.
  bank.settle({ project: KEY, kind: 'decision', subject: 'Password hashing', statement: 'Passwords are hashed with argon2.' });
  assert.doesNotMatch(look('password hashing').split('\n')[0]!, /Because/);
});
test('A reason goes when its words are forgotten, and the decision stays', async (t) => {
  const { p, post } = await shop(t) as any, bank = p.bank, ev = bank.addEvidence({ project: KEY, source: 'thread', ref: 'm/t#1', author: 'You', role: 'owner', text: 'Hallam Bakery complained loudly about the old price list last Tuesday morning.' });
  bank.settle({ project: KEY, kind: 'decision', subject: 'Price list', statement: 'There is one price list.', because: 'Hallam Bakery complained loudly about the old price list last Tuesday morning' });
  assert.equal((await post('bank/forget', { evidence: ev.id })).status, 200);
  const f = bank.facts({ project: KEY })[0];
  assert.equal(f.statement, 'There is one price list.');
  assert.equal(f.because, null);
});
