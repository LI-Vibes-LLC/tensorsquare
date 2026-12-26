// A new version is mentioned by one agent a day, to the owner and to nobody else, and a no holds for that version. Made-up versions, made-up keys.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
// @ts-ignore: plain JavaScript, on purpose
import { createConnector } from '../connector/tensorbank.mjs';
import { Mention, NEWS } from '../src/mention.ts';
import { NOTICE, PURPOSE } from '../src/updates.ts';
import { door } from './agents-parts.ts';
import { DAY, KEY } from './square-parts.ts';

const { privateKey, publicKey } = generateKeyPairSync('ed25519'), keys = [publicKey.export({ type: 'spki', format: 'der' }).toString('base64')];
const notice = (version: string, notes = ['Purple is a colour now.']) => { const signed = JSON.stringify({ app: 'tensorsquare', version, at: Date.now(), file: `tensorsquare-${version}.tar.gz`, url: `https://example.com/${version}.tar.gz`, sha256: 'a'.repeat(64), bytes: 10, notes }); return JSON.stringify({ signed, signature: sign(null, Buffer.from(PURPOSE + signed), privateKey).toString('base64') }); };
/** A Square in which that version is ready. */
async function ready(t: TestContext, version = '9.9.9') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'news-')), put = (v: string) => fs.writeFileSync(path.join(home, 'updates', NOTICE), notice(v));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'updates'));
  put(version);
  const s = await door(t, { home, updating: { keys, get: async () => new Response(null, { status: 404 }), start: async () => undefined } } as any);
  s.p.bank.settle({ project: 'everywhere', kind: 'rule', subject: 'Tests', statement: 'Every fix comes with a test.' });
  const hello = async (a: { rpc: (m: string, p?: object) => Promise<any> }, client = 'claude-code') => (await a.rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: client, version: '1' } })).result as { instructions: string; _meta: any };
  return { ...s, put, hello, home };
}

test('One agent a day says it, whatever comes out meanwhile', async (t) => {
  const s = await ready(t), a = await s.begin('First'), b = await s.begin('Second'), one = (await s.hello(a)).instructions;
  assert.match(one, /Every fix comes with a test[\s\S]*For the owner, from TensorSquare: version 9\.9\.9 is ready \(they have \S+\)\. Say so in one sentence/);
  assert.ok(!(await s.hello(b)).instructions.includes(NEWS), 'the second one does not');
  assert.ok(!(await s.hello(a)).instructions.includes(NEWS), 'nor the same one again');
  s.put('9.9.10');
  assert.ok(!(await s.hello(b)).instructions.includes(NEWS), 'nor about another version on the same day');
  // The next day, whoever comes first, about the newest.
  s.p.marks.set('news:said', String(Date.now() - DAY - 1));
  assert.match((await s.hello(b)).instructions, /version 9\.9\.10 is ready/);
});

test('The rules of the owner come first: the news takes only the room they leave, in fewer words if need be, or waits', async (t) => {
  const s = await ready(t), a = await s.begin('First'), rule = (i: number) => s.p.bank.settle({ project: KEY, kind: 'rule', subject: `Rule ${i}`, statement: `Rule number ${i} is written down here so that there are many of them.` }), rules = (x: string) => x.match(/^- Rule:.*$/gm)!;
  let saw = 0, waited = 0;
  for (let i = 0; i < 60; i++) {
    rule(i);
    s.p.marks.drop('news:said');
    s.p.settings.set({ updates: 'off' });
    const bare = (await s.hello(a)).instructions;
    s.p.settings.set({ updates: 'tell' });
    const told = (await s.hello(a)).instructions;
    assert.deepEqual(rules(told), rules(bare));
    assert.ok(told.startsWith(bare));
    assert.ok(told.length <= 4096, `Claude Code shows 4,096 letters, and this has ${told.length}`);
    if (told.includes(NEWS)) saw++; else { waited++; assert.equal(s.p.marks.get('news:said'), null, 'and it is not used up'); }
  }
  assert.ok(saw > 20, String(saw));
});

test('The owner’s no holds for that version. It can be taken back, and the next one is mentioned again', async (t) => {
  const s = await ready(t), a = await s.begin('First');
  assert.equal((await s.get('settings')).updates.quiet, false);
  const r = await a.do('updates/quiet', { version: '9.9.9' });
  assert.ok(r.ok, r.text);
  assert.ok(!(await s.hello(a)).instructions.includes(NEWS));
  assert.equal((await s.get('settings')).updates.quiet, true);
  assert.equal((await s.get('updates')).quiet, true);
  // Undo, from the list of what agents did.
  const did = (await s.get('rights')).did[0];
  assert.equal(did.can, true);
  await s.post('rights/undo', { id: did.id });
  assert.ok((await s.hello(a)).instructions.includes(NEWS));
  await s.post('updates/quiet', { version: '9.9.9' });
  s.put('9.9.10');
  s.p.marks.drop('news:said');
  assert.match((await s.hello(a)).instructions, /version 9\.9\.10/);
  assert.equal((await s.post('updates/quiet', { version: '9.9.9' })).status, 409, 'not one that is not out');
  // The agent cannot install it by itself: that asks for the owner's word.
  assert.match((await a.do('updates/install', { version: '9.9.10' })).text, /needs the owner’s word/);
});

test('Nobody hears it who does not talk to the owner, may not know, or keeps it from its model', async (t) => {
  const s = await ready(t), a = await s.begin('First'), quiet = async (x: any, why: string, client?: string) => assert.ok(!(await s.hello(x, client)).instructions.includes(NEWS), why);
  await quiet(a, 'Codex keeps the first words from its model', 'codex-mcp-client');
  await quiet(s.as(s.connections.create({ name: 'Helper', kind: 'agent', projects: 'all' }), 'thread:subagent:abc'), 'a helper');
  await quiet(s.as(s.connections.create({ name: 'Some', kind: 'agent', projects: [KEY] }), a.th), 'one for some projects');
  await s.rights({ areas: { doors: 'none' } });
  await quiet(a, 'that part is closed to agents');
  await s.rights({ areas: { memory: 'none' } });
  assert.equal((await s.hello(a)).instructions, '', 'nobody says that there is a memory');
  await s.rights({});
  for (const how of ['night', 'off']) { s.p.settings.set({ updates: how as any }); await quiet(a, how); }
  s.p.settings.set({ updates: 'tell' });
  await s.post('updates/install', { version: '9.9.9' });
  await quiet(a, 'it is being installed');
  // None of them used up the one a day.
  assert.equal(s.p.marks.get('news:said'), null);
});

test('One that went wrong here is not recommended', () => {
  const had = new Map<string, string>(), marks = { get: (k: string) => had.get(k) ?? null, set: (k: string, v: string) => void had.set(k, v), drop: (k: string) => void had.delete(k) }, view = { version: '1.0.0', how: 'tell', doing: null, ready: { version: '1.0.1', failed: false, notes: [] as string[] } }, m = new Mention(marks as any, () => view as any);
  view.ready.failed = true;
  assert.equal(m.next(4000), null);
  view.ready.failed = false;
  const [long, short] = [m.next(4000)!, m.next(260)!];
  assert.ok(long.text.length > short.text.length && short.text.length <= 260);
  assert.equal(m.next(100), null, 'never a part of it');
  long.said();
  assert.equal(m.next(4000), null);
  (view as any).ready = null;
  assert.equal(m.next(4000, Date.now() + 2 * DAY), null);
  assert.throws(() => m.set('1.0.1', false), /no newer version/);
});

test('The connector passes it on once and keeps it nowhere; a helper’s hook does not ask for it', async (t) => {
  const s = await ready(t), dir = path.join(s.home, 'keys'), a = s.connections.create({ name: 'Desk', kind: 'agent', projects: 'all' }), config = path.join(dir, 'connector.json');
  const ask = async (o: object = {}, off = false, client?: string) => { const out: any[] = []; await createConnector({ env: { TENSORBANK_URL: s.base, TENSORBANK_TOKEN: a.token, TENSORBANK_CONFIG: config }, folder: s.home, log: () => 0, write: (x: string) => out.push(JSON.parse(x)), ...(off ? { fetchImpl: async () => { throw new Error('off'); } } : {}), ...o } as any).handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: client ? { clientInfo: { name: client } } : {} }); return out[0].result.instructions as string; };
  assert.ok(!(await ask({ hook: true })).includes(NEWS));
  assert.equal(s.p.marks.get('news:said'), null, 'and it is not used up by that');
  assert.ok(!(await ask({}, false, 'codex-mcp-client')).includes(NEWS), 'Codex keeps the first words from its model, also behind the connector');
  assert.equal(s.p.marks.get('news:said'), null);
  const said = await ask();
  assert.match(said, /Every fix comes with a test[\s\S]*For the owner, from TensorSquare: version 9\.9\.9/);
  const later = await ask({}, true);
  assert.match(later, /Every fix comes with a test/);
  assert.ok(!later.includes(NEWS), 'without a connection the rules are there, and no news');
  // The hook that Codex runs for its own session does.
  s.p.marks.drop('news:said');
  assert.ok((await ask({ hook: true, news: true })).includes(NEWS));
  // A connector from before does not know it, so the Square does not count it as said.
  s.p.marks.drop('news:said');
  const r = await (await fetch(`${s.base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/json', 'x-tensorbank-connector': 'old' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) })).json() as any;
  assert.deepEqual([r.result._meta.news, r.result.instructions.includes(NEWS), s.p.marks.get('news:said')], [undefined, false, null]);
});
