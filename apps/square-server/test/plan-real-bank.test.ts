import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { getSetting, setSetting } from '../src/db.js';
import { MODEL_KEYS, planSealer } from '../src/plan/store.js';
import { askOutcomes, outcomeView, planPass, PLAN, runQueue, SUBMIT_LIMITS } from '../src/plan/worker.js';
import { harness, type Harness } from './helpers.js';
import { fakeOpenAI, planEnv, type FakeOpenAI } from './plan/fake-openai.js';
import { bankModule, bankRecord, bankWork, startRealBank, type RealBank } from './plan/real-bank.js';

// Round b2-rc's class rule: every plan behaviour that depends on what TensorBank hands out is tested against the real
// fork Bank, in-process (as assistants.test.ts runs it). The fake stays for OpenAI only.

let h: Harness;
let f: FakeOpenAI;
let bank: RealBank;
afterEach(async () => {
  await h?.close();
  await f?.close();
  await bank?.close();
});

async function setup() {
  const key = randomBytes(32);
  bank = await startRealBank(key);
  f = await fakeOpenAI();
  h = await harness({
    env: { ...planEnv(f.base), TS_BANK_ADMIN_URL: bank.adminUrl, TS_BANK_MCP_URL: bank.mcpUrl },
    beforeOpen: (dir) => {
      fs.mkdirSync(path.join(dir, 'secrets'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'secrets', 'bank.key'), key.toString('base64url'), { mode: 0o600 });
    },
  });
  // Signed in through the card; the built-in assistant made and synced to the Bank.
  const s = await h.api('POST', '/api/v1/plan/sign-in');
  const url = new URL(s.body.url as string);
  const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
  const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
  expect((await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`)).status).toBe(200);
  await planPass(h.sq);
  await h.worker.bank();
  return getSetting(h.sq.db, PLAN.principal)!;
}
const responses = () => f.requests.filter((r) => r.path === '/v1/responses').length;
/** The asks that ended, as the card shows them (read from the journal now). */
const ended = () => askOutcomes(h.sq).map((o) => outcomeView(h.sq, o));
const leasedBy = (workId: string) => (bank.db.prepare('SELECT lease_by FROM work_items WHERE id = ?').get(workId) as { lease_by: string | null }).lease_by;
const ask = async (ids: string[]) => expect((await h.api('POST', '/api/v1/plan/run', { work_ids: ids })).body).toMatchObject({ accepted: ids });
/** An answer the real Bank accepts: it cites the item's record. */
const cites = (rec: string) => f.set({ replyText: JSON.stringify({ title: 'T', summary_md: `What it says [${rec}]` }) });
const claims = () => h.sq.db.prepare('SELECT COUNT(*) AS n FROM plan_calls').get() as { n: number };
/** Every handout the real Bank gave the plan, as the plan received it. */
function recordHandouts() {
  const seen: Record<string, unknown>[] = [];
  const b = h.sq.bank!;
  const real = b.callTool.bind(b);
  b.callTool = async (...args: Parameters<typeof real>) => {
    const out = await real(...args);
    if (args[1] === 'tensorbank_next_work') for (const i of ((out.structuredContent ?? {}) as { items?: Record<string, unknown>[] }).items ?? []) seen.push(i);
    return out;
  };
  return seen;
}

describe('W on the real Bank: only what the owner asked for (consult W)', () => {
  it('QC-b2-rc-1, rc2-3: items made due by the owner, an app\'s confirmed save and a bot\'s librarian ask: 50 passes with no ask call nothing and take nothing; one ask sends only that item', async () => {
    await setup();
    const own = await bankWork(bank, 'summarize', [await bankRecord(bank, { origin: 'owner', title: 'Lantern pricing' })]);
    const app = await bankWork(bank, 'digest', [await bankRecord(bank, { origin: 'agent', confirmed: true })]);
    // A bot of the owner's asks the Librarian, as the real Bank's tool does it (its policy lets it read; the Librarian on).
    const bot = await h.addAgent({ name: 'Research bot', vendor: 'openai', reachability: ['pull'] });
    await h.worker.bank();
    const { presetPolicy } = await bankModule('agents.ts');
    expect((await h.api('PUT', `/bank/api/agents/${bot.id}/policy`, { policy: presetPolicy('personal', 'Agent inbox', true) })).status).toBe(200);
    const { setLibrarian, askLibrarian } = await bankModule('librarian.ts');
    const { getPrincipal: bankPrincipal } = await bankModule('principals.ts');
    setLibrarian(bank.db, bot.id, true);
    const asked = await askLibrarian(bank.db, bankPrincipal(bank.db, bot.id), { topic: 'Lantern pricing' });
    const lib = (bank.db.prepare('SELECT work_item_id FROM librarian_requests WHERE id = ?').get(asked.request_id) as { work_item_id: string }).work_item_id;
    expect(lib).toMatch(/^wrk_/);
    const seen = recordHandouts();
    for (let i = 0; i < 50; i++) await planPass(h.sq);
    expect(responses()).toBe(0);
    expect(seen).toEqual([]);
    for (const id of [own, app, lib]) expect(leasedBy(id)).toBeNull();
    // The owner asks for the librarian brief: that item alone is sent (the owner's click is the only proof it is theirs).
    await ask([lib]);
    await planPass(h.sq);
    await planPass(h.sq);
    expect(responses()).toBeGreaterThanOrEqual(1);
    expect(responses()).toBeLessThanOrEqual(3);
    expect(new Set(seen.map((i) => i.work_id))).toEqual(new Set([lib]));
    expect((seen[0]!.params as Record<string, unknown>).principal_id).toBeUndefined();
    expect(leasedBy(own)).toBeNull();
    expect(leasedBy(app)).toBeNull();
  });
});

describe('M on the real Bank: an ask is one attempt (consult M)', () => {
  it('QC-b2-rc-14, rc2-8: an ask the Bank isn\'t offering now (another worker holds it, or it ended) ends with its reason; nothing is retried by itself', async () => {
    await setup();
    const { createPrincipal } = await bankModule('principals.ts');
    const other = createPrincipal(bank.db, { kind: 'assistant', name: 'Another app' });
    const held = await bankWork(bank, 'summarize', [await bankRecord(bank, { origin: 'owner' })]);
    const endedItem = await bankWork(bank, 'summarize', [await bankRecord(bank, { origin: 'owner' })]);
    bank.db.prepare('UPDATE work_items SET lease_by = ?, lease_until = ? WHERE id = ?').run(other.id, new Date(Date.now() + 3600_000).toISOString(), held);
    await ask([held, endedItem]);
    bank.db.prepare("UPDATE work_items SET status = 'cancelled' WHERE id = ?").run(endedItem);
    await planPass(h.sq);
    await planPass(h.sq);
    await planPass(h.sq);
    expect(runQueue(h.sq)).toEqual([]);
    expect(ended().map((o) => [o.id, o.status === 'done'])).toEqual([
      [endedItem, false],
      [held, false],
    ]);
    for (const o of ended()) expect(o.text).toMatch(/isn’t offering it now/);
    expect(responses()).toBe(0);
    expect(claims().n).toBe(0);
  });

  it('QC-b2-rc-13, rc2-8, rc2-9: an ask whose item the Bank replaced (its record changed) is done as the replacement, in one claim', async () => {
    await setup();
    const rec = await bankRecord(bank, { origin: 'owner', title: 'Before' });
    const first = await bankWork(bank, 'summarize', [rec]);
    cites(rec);
    await ask([first]);
    bank.db.prepare("UPDATE records SET title = 'After', body_md = body_md || ' Edited.', body_sha256 = 'changed' WHERE id = ?").run(rec);
    const seen = recordHandouts();
    await planPass(h.sq);
    expect(responses()).toBe(1);
    const done = h.sq.db.prepare('SELECT work_id, ask_id, state FROM plan_calls').all() as { work_id: string; ask_id: string; state: string }[];
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ ask_id: first, state: 'submitted' });
    // One claim (the Bank's answer is the item) and one look at the send; the replacement, when the Bank made one, is what was done.
    expect(seen.length).toBe(2);
    const { currentWorkId } = await bankModule('work.ts');
    expect(done[0]!.work_id).toBe(currentWorkId(bank.db, first));
    expect(ended()[0]).toMatchObject({ id: first, status: 'done' });
  });

  it('QC-b2-rc-16, rc-17, rc2-17: a kept answer over the Bank\'s limits fails that item only, before any wait; other work goes on', async () => {
    await setup();
    const nextRec = await bankRecord(bank, { origin: 'owner' });
    const next = await bankWork(bank, 'summarize', [nextRec]);
    cites(nextRec);
    const kept = await bankWork(bank, 'summarize', [await bankRecord(bank, { origin: 'owner' })]);
    const at = new Date(h.sq.now()).toISOString();
    h.sq.db
      .prepare("INSERT INTO plan_calls (id, work_id, task, attempt, route, model, state, prompt_sha256, ask_id, ask_at, playbook_version, reply_sealed, started_at) VALUES ('pca_big', ?, 'summarize', 1, 'official', 'gpt-test', 'answered', 'x', ?, ?, 1, ?, ?)")
      .run(kept, kept, at, planSealer(h.sq).seal(JSON.stringify({ title: 'T', summary_md: 'x'.repeat(SUBMIT_LIMITS.summaryMax + 1) }), 'plan:reply:pca_big'), at);
    // A wait set by an earlier error: replay doesn't wait for it (rc-17).
    setSetting(h.sq.db, PLAN.retryAt, String(h.sq.now() + 3600_000));
    await planPass(h.sq);
    expect(h.sq.db.prepare("SELECT state FROM plan_calls WHERE id = 'pca_big'").get()).toEqual({ state: 'failed' });
    setSetting(h.sq.db, PLAN.retryAt, '');
    await ask([next]);
    await planPass(h.sq);
    expect(responses()).toBe(1);
    expect((bank.db.prepare('SELECT status FROM work_items WHERE id = ?').get(next) as { status: string }).status).toBe('done');
  });

  it('QC-b2-rc2-17: a result the Bank\'s schema refuses is fed back to the model with the schema\'s words, like a rejection', async () => {
    await setup();
    const rec = await bankRecord(bank, { origin: 'owner' });
    const item = await bankWork(bank, 'summarize', [rec]);
    // Within the four lengths the plan checks itself, but not the shape the Bank's schema wants.
    f.set({ replyText: JSON.stringify({ title: 'T', summary_md: `What it says [${rec}]`, items: [{ kind: 'neither', text: 'x', quote: 'y' }] }) });
    await ask([item]);
    await planPass(h.sq);
    expect(ended()[0]?.text).toMatch(/rejected 3 times/);
    expect(responses()).toBe(3);
    const second = JSON.parse(f.requests.filter((r) => r.path === '/v1/responses')[1]!.body).input[0].content[0].text as string;
    expect(second).toContain('schema refused it');
    expect(second).toMatch(/items/);
    expect(ended()[0]).toMatchObject({ id: item, status: 'not_done', text: expect.stringMatching(/rejected 3 times/) });
  });

  it('QC-b2-rc-12: an answer holding a Square credential never reaches the Bank; the ask ends', async () => {
    await setup();
    const item = await bankWork(bank, 'summarize', [await bankRecord(bank, { origin: 'owner' })]);
    f.set({ replyText: JSON.stringify({ title: 'T', summary_md: `The key is tsak_${'A1b2C3d4'.repeat(4)} [rec_x]` }) });
    await ask([item]);
    await planPass(h.sq);
    expect(responses()).toBe(1);
    expect((bank.db.prepare('SELECT COUNT(*) AS n FROM work_submissions WHERE work_item_id = ?').get(item) as { n: number }).n).toBe(0);
    expect(h.sq.db.prepare('SELECT error FROM plan_calls WHERE work_id = ? ORDER BY rowid LIMIT 1').get(item)).toMatchObject({ error: 'credential' });
    expect(runQueue(h.sq)).toEqual([]);
  });

  it('QC-b2-rc2-14: an owner\'s "no saving" rule for the built-in assistant is seen before paying: no call, the ask ends with the reason, later passes run', async () => {
    const me = await setup();
    const item = await bankWork(bank, 'summarize', [await bankRecord(bank, { origin: 'owner' })]);
    const { getPrincipal, NO_SESSION } = await import('../src/principals.js');
    h.sq.patchAgent(getPrincipal(h.sq.db, h.sq.ownerId())!, me, { rules: [...getPrincipal(h.sq.db, me)!.rules, { effect: 'deny', action: 'message.remember', target: '*' }] }, { proof: NO_SESSION('fixture') });
    await ask([item]);
    const r = await planPass(h.sq);
    expect(r.why).not.toBe('error');
    expect(responses()).toBe(0);
    expect(ended()[0]).toMatchObject({ id: item, status: 'not_done', text: expect.stringMatching(/may not save/) });
    expect((await planPass(h.sq)).why).toBe('nothing to do');
  });

  it('QC-b2-rc2-13: three answers at most per ask, counted from the journal across hours and passes', async () => {
    await setup();
    const item = await bankWork(bank, 'summarize', [await bankRecord(bank, { origin: 'owner' })]);
    f.set({ replyText: 'not an answer' });
    await h.api('PUT', '/api/v1/plan', { hourly_cap: 1 });
    await ask([item]);
    await planPass(h.sq);
    expect(responses()).toBe(1);
    // The cap stopped it after one answer: the ask ends (attempted), with its reason; nothing restarts the count.
    expect(runQueue(h.sq)).toEqual([]);
    expect(ended()[0]!.text).toMatch(/hourly cap/);
  });

  it('consult U on the real Bank: a model the plan doesn\'t offer is a card state; no item is touched, and the ask waits for another choice', async () => {
    await setup();
    const rec = await bankRecord(bank, { origin: 'owner' });
    const item = await bankWork(bank, 'summarize', [rec]);
    cites(rec);
    f.set({ offered: ['gpt-test'] });
    expect((await h.api('PUT', '/api/v1/plan', { model: 'gpt-typo', model_key: ((await h.api('GET', '/api/v1/plan?brief=1')).body as { model_key: string }).model_key })).status).toBe(200);
    await ask([item]);
    await planPass(h.sq);
    expect(f.modelsAsked()).toEqual(['gpt-typo']);
    const v = (await h.api('GET', '/api/v1/plan')).body as Record<string, unknown>;
    expect(v).toMatchObject({ model_refused: true, state: { state: 'model_refused' } });
    expect(runQueue(h.sq)).toEqual([item]);
    expect((bank.db.prepare('SELECT status, held_until FROM work_items WHERE id = ?').get(item) as Record<string, unknown>)).toMatchObject({ status: 'pending', held_until: null });
    // Passes stop until the choice changes; then the ask runs.
    await planPass(h.sq);
    expect(f.modelsAsked()).toHaveLength(1);
    expect((await h.api('PUT', '/api/v1/plan', { model: null, model_key: ((await h.api('GET', '/api/v1/plan?brief=1')).body as { model_key: string }).model_key })).status).toBe(200);
    expect(JSON.parse(getSetting(h.sq.db, MODEL_KEYS.model)!)).toEqual({});
    await planPass(h.sq);
    expect(f.modelsAsked()).toEqual(['gpt-typo', 'gpt-test']);
    expect((bank.db.prepare('SELECT status FROM work_items WHERE id = ?').get(item) as { status: string }).status).toBe('done');
  });
});
