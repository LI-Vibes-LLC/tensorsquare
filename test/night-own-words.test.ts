import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ownWords } from '../src/bank/own-words.ts';
import { KEY, shop } from './square-parts.ts';

test('An agent proposes what it heard in its task, and the owner sees their own sentence beside it', async (t) => {
  const { t3, p, get, post, base } = await shop(t, { demo: false }) as any;
  const x = t3.add({ title: 'Checkout', projectId: 'p1', status: 'completed' }, [['you', 'The button is too small. And from now on every price is shown with tax. Go on.'], ['agent', 'Every price is shown with tax now, and I will remember that prices are shown with tax.']]);
  const other = t3.add({ title: 'Other', projectId: 'p1', status: 'completed' }, [['you', 'Show every price without tax in the export.']]);
  assert.ok(other);
  await p.hub.sync();
  const { token } = p.connections.create({ name: 'Laptop', kind: 'agent', projects: 'all' });
  const save = async (args: object, threadId: string | null) => (await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tensorbank-project': KEY, ...(threadId ? { 'x-t3-thread-id': threadId, 'x-tensorbank-machine': t3.environmentId } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_save', arguments: args } }) })).json() as any).result;
  const rule = { text: 'The owner wants prices with tax.', kind: 'rule', subject: 'Prices and tax', statement: 'Every price is shown with tax.' };
  assert.equal((await save(rule, x.threadId)).isError, false);
  const [f] = (await get('bank?part=open')).facts;
  assert.equal(f.yours.text, 'And from now on every price is shown with tax.', 'the owner’s sentence, not the agent’s and not the one of another task');
  assert.equal((await post('bank/settle', { project: KEY, kind: 'rule', subject: f.subject, statement: f.statement, replaces: f.id, standing: null, evidenceId: f.yours.evidence, quote: f.yours.text })).status, 200);
  assert.equal(p.bank.facts({}).find((y: any) => y.subject === 'Prices and tax').quote, f.yours.text, 'what is settled rests on it');
  // The same words twice are one note, and a second note of that task still gets in after the first was forgotten.
  const note = async (text: string) => JSON.parse((await save({ text }, x.threadId)).content[0].text);
  const a = await note('The tax rate lies in tax.json.');
  assert.equal((await note('The tax rate lies in tax.json.')).id, a.id);
  p.bank.forget({ evidenceId: a.id });
  assert.equal((await note('Receipts are made in receipt.ts.')).saved, true);
  // From a terminal nobody can say who typed. Then nothing is claimed.
  await save({ ...rule, subject: 'Currency', statement: 'Every price is shown in dollars with tax.' }, null);
  assert.equal((await get('bank?part=open')).facts.find((y: any) => y.subject === 'Currency').yours, undefined);
});
test('Nothing is shown as the owner’s words when too little fits', () => {
  assert.equal(ownWords('Deploys run on Friday.', ['Please fix the button.', 'Friday is fine.']), null);
  assert.equal(ownWords('Only pyaot.py may be edited.', ['Continue, only edit pyaot.py']), 'Continue, only edit pyaot.py');
});
