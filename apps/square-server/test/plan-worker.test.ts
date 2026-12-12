import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getSetting } from '../src/db.js';
import { getPrincipal, NO_SESSION } from '../src/principals.js';
import { officialExchange } from '../src/plan/official.js';
import { pkce } from '../src/plan/route.js';
import { loadTokens } from '../src/plan/tokens.js';
import { askOutcomes, outcomeView, planPass, PLAN, runQueue, systemPrompt } from '../src/plan/worker.js';
import { harness, type Harness } from './helpers.js';
import { fakeBank, type FakeItem } from './plan/fake-bank.js';
import { fakeOpenAI, planEnv, type FakeOpenAI } from './plan/fake-openai.js';

// B2 steps 4-5: the plan job and the owner API, against a fake OpenAI and a fake TensorBank (the Bank's tools as the
// built-in assistant calls them). No test calls OpenAI. Round b2 changed the import (an owner-started attempt, then the
// owner confirms the account); the cases below follow it.

let h: Harness;
let f: FakeOpenAI;
afterEach(async () => {
  await h?.close();
  await f?.close();
});

async function setup(queue: FakeItem[] = [], verdicts: string[] = []) {
  f = await fakeOpenAI();
  h = await harness({ env: planEnv(f.base) });
  const bank = fakeBank(queue, verdicts);
  (h.sq as unknown as { bank: unknown }).bank = bank;
  return bank;
}
const view = async () => (await h.api('GET', '/api/v1/plan')).body as Record<string, unknown>;
/** The asks that ended, as the card shows them (read from the journal now). */
const ended = () => askOutcomes(h.sq).map((o) => outcomeView(h.sq, o));
const responses = () => f.requests.filter((r) => r.path === '/v1/responses').length;
const ask = async (ids: string[]) => expect((await h.api('POST', '/api/v1/plan/run', { work_ids: ids })).body).toMatchObject({ accepted: ids });

/** The official sign-in through the owner API and the loopback callback, then the worker's adoption. */
async function signInThroughCard() {
  const s = await h.api('POST', '/api/v1/plan/sign-in');
  expect(s.status, JSON.stringify(s.body)).toBe(200);
  const url = new URL(s.body.url as string);
  const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
  const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
  const cb = await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`);
  expect(cb.status).toBe(200);
  await planPass(h.sq);
  return s.body.attempt as string;
}

/** A sign-in made on "the owner's computer": the code exchanged outside the Square, as the helper does. */
async function laptopSignIn() {
  const { verifier, challenge } = pkce();
  const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=n&challenge=${challenge}`)).json()) as { code: string }).code;
  return officialExchange(h.sq, { kind: 'code', attempt: 'pla_x', code, verifier, client_id: 'oaiapp_test', nonce: 'n', redirect_uri: 'http://127.0.0.1:1/auth/callback' });
}

describe('B2: the owner API', () => {
  it('is the owner\'s; defaults are off; route 2 needs the risk ticked', async () => {
    await setup();
    expect((await h.api('GET', '/api/v1/plan', undefined, { cookie: null })).status).toBe(401);
    expect(await view()).toMatchObject({ route: null, signed_in: false, background_offered: false, background: false, hourly_cap: 30, tasks: [], local: true });
    expect((await h.api('PUT', '/api/v1/plan', { route: 'codex' })).status).toBe(400);
    expect((await h.api('PUT', '/api/v1/plan', { route: 'codex', acknowledge_risk: true })).body).toMatchObject({ route: 'codex', codex_acknowledged: true });
    // Background work isn't offered in this release (consult W): the switch and the task ticks are refused.
    expect((await h.api('PUT', '/api/v1/plan', { tasks: ['summarize'] })).status).toBe(400);
    expect((await h.api('PUT', '/api/v1/plan', { background: true })).status).toBe(400);
    expect((await h.api('PUT', '/api/v1/plan', { background: false })).status).toBe(200);
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    expect((await fetch(`${h.base}/api/v1/plan`, { headers: { authorization: `Bearer ${a.key}` } })).status).toBe(401);
  });

  it('the official sign-in: loopback callback with a single-use state; the worker adopts it; the built-in assistant has no key', async () => {
    await setup();
    const attempt = await signInThroughCard();
    expect(await view()).toMatchObject({ signed_in: true, account: 'owner@example.com', route: 'official', models: ['gpt-test'], state: { state: 'ok' } });
    expect(getSetting(h.sq.db, PLAN.clientId)).toBe('oaiapp_test');
    const me = getPrincipal(h.sq.db, getSetting(h.sq.db, PLAN.principal)!)!;
    expect(me).toMatchObject({ role: 'assistant', status: 'active' });
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM agent_keys WHERE principal_id = ? AND revoked_at IS NULL').get(me.id) as { n: number }).n).toBe(0);
    // The callback's state is single use.
    expect((await fetch(`${h.base}/auth/callback?code=x&state=${attempt}&client_id=oaiapp_test`)).status).toBe(400);
    // Not on loopback: no callback, no official sign-in.
    expect((await fetch(`${h.base.replace('127.0.0.1', 'localhost')}/auth/callback?state=${attempt}`)).status).toBe(404);
  });

  it('a sign-in moved from the owner\'s computer: for an attempt the owner started, refreshed at once, then confirmed before use', async () => {
    await setup();
    const laptop = await laptopSignIn();
    const started = await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true });
    expect(started.body).toMatchObject({ route: 'import' });
    const attempt = started.body.attempt as string;
    expect((await h.api('POST', '/api/v1/plan/credentials', { attempt, refresh_token: laptop.refresh_token, client_id: 'oaiapp_test' })).status).toBe(200);
    await planPass(h.sq);
    // Refreshed at once (the copy it came from stops working), but not used until the owner confirms the account.
    expect(loadTokens(h.sq)!.refresh_token).not.toBe(laptop.refresh_token);
    expect(await view()).toMatchObject({ signed_in: false, confirm: { attempt, account: 'owner@example.com' } });
    expect((await h.api('POST', '/api/v1/plan/confirm', { attempt, use: true })).status).toBe(200);
    await planPass(h.sq);
    expect(await view()).toMatchObject({ signed_in: true, account: 'owner@example.com', confirm: null, models: ['gpt-test'] });
    // The laptop's copy no longer works (and using it would void the whole sign-in, as OpenAI does).
    const reuse = await fetch(`${f.base}/api/accounts/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: laptop.refresh_token, client_id: 'oaiapp_test' }) });
    expect(reuse.status).toBe(400);
  });

  it('the desktop helper\'s plan-signin: the helper learns only where to sign in and the owner\'s attempt; its upload is taken once and rotated at once', async () => {
    await setup();
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    const made = await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [a.id] });
    const key = made.body.key as string;
    const hk = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
    expect(await (await fetch(`${h.base}/api/helper/v1/plan`, { headers: hk })).json()).toEqual({ auth_url: f.base, client_id: null, attempt: null });
    const attempt = (await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).body.attempt as string;
    expect(await (await fetch(`${h.base}/api/helper/v1/plan`, { headers: hk })).json()).toEqual({ auth_url: f.base, client_id: null, attempt });
    const pc = await laptopSignIn();
    const up = await fetch(`${h.base}/api/helper/v1/plan/credentials`, { method: 'POST', headers: hk, body: JSON.stringify({ attempt, refresh_token: pc.refresh_token, client_id: 'oaiapp_test' }) });
    expect(up.status).toBe(200);
    expect(await up.json()).toEqual({ imported: true, attempt });
    await planPass(h.sq);
    expect(loadTokens(h.sq)!.refresh_token).not.toBe(pc.refresh_token);
    expect(JSON.stringify(h.sq.journal.list({ limit: 200 }))).toContain('desktop helper');
    // A revoked helper key sends nothing.
    await h.api('DELETE', `/api/v1/helpers/${(made.body.helper as { id: string }).id}`);
    expect((await fetch(`${h.base}/api/helper/v1/plan`, { headers: hk })).status).toBe(401);
    // The helper script carries the command.
    expect(fs.readFileSync(path.resolve(import.meta.dirname, '../src/helper/helper.ps1'), 'utf8')).toContain("$args[0] -eq 'plan-signin'");
  });

  it('sign-out: the worker revokes and forgets', async () => {
    await setup();
    await signInThroughCard();
    const rt = loadTokens(h.sq)!.refresh_token;
    expect((await h.api('POST', '/api/v1/plan/sign-out')).body).toMatchObject({ sign_out_pending: true });
    await planPass(h.sq);
    expect(await view()).toMatchObject({ signed_in: false, sign_out_pending: false, sign_out_result: { remote: true, route: 'official' } });
    expect(f.requests.some((r) => r.path === '/oauth/revoke')).toBe(true);
    expect(f.revoked(rt)).toBe(true);
  });
});

describe('B2: the plan job', () => {
  it('nothing runs until the owner asks; then the asked item, paid once, recorded by hash only, with its outcome', async () => {
    const bank = await setup([{ work_id: 'wrk_a1', task: 'summarize' }]);
    await signInThroughCard();
    await planPass(h.sq);
    expect(responses()).toBe(0);
    await ask(['wrk_a1']);
    // The run endpoint only records the ask (consult M): no Bank call from it.
    expect(bank.calls).toEqual([]);
    await planPass(h.sq);
    expect(responses()).toBe(1);
    // One claim and one non-claiming look at the send gate; never a second claim.
    expect(bank.calls.filter((c) => c.name === 'tensorbank_next_work').map((c) => c.look)).toEqual([false, true]);
    const submit = bank.calls.find((c) => c.name === 'tensorbank_submit_result')!;
    expect(submit.args).toMatchObject({ work_id: 'wrk_a1', playbook_version: 3, model: 'gpt-test', title: 'T', summary_md: 'S' });
    expect(h.sq.db.prepare("SELECT state, reply_sealed, ask_id FROM plan_calls WHERE work_id = 'wrk_a1'").get()).toEqual({ state: 'submitted', reply_sealed: null, ask_id: 'wrk_a1' });
    expect(runQueue(h.sq)).toEqual([]);
    expect(ended()).toMatchObject([{ id: 'wrk_a1', status: 'done', text: 'Done with your plan.' }]);
    expect((await view()).outcomes).toMatchObject([{ id: 'wrk_a1', status: 'done' }]);
    const events = JSON.stringify(h.sq.journal.list({ limit: 500 }));
    expect(events).toContain('plan.model_calling');
    expect(events).not.toContain('Summarise.');
    // No issued token anywhere: history, square.db, the data folder outside plan/.
    const db = fs.readFileSync(path.join(h.sq.config.dataDir, 'square.db')).toString('latin1');
    for (const token of f.issued) {
      expect(events).not.toContain(token);
      expect(db).not.toContain(token);
    }
  });

  it('the hourly cap, the pause and the built-in assistant switched off all stop it; an ask not attempted waits', async () => {
    await setup([{ work_id: 'wrk_a1', task: 'summarize' }, { work_id: 'wrk_a2', task: 'summarize' }, { work_id: 'wrk_a3', task: 'summarize' }]);
    await signInThroughCard();
    await h.api('PUT', '/api/v1/plan', { hourly_cap: 1 });
    await ask(['wrk_a1', 'wrk_a2', 'wrk_a3']);
    await planPass(h.sq);
    await planPass(h.sq);
    expect(responses()).toBe(1);
    // The card computes the cap itself; the asks behind it wait, not attempted.
    expect((await view()).state).toMatchObject({ state: 'cap' });
    expect(runQueue(h.sq)).toEqual(['wrk_a2', 'wrk_a3']);
    await h.api('PUT', '/api/v1/plan', { hourly_cap: 30 });
    h.sq.setPaused(getPrincipal(h.sq.db, h.sq.ownerId())!, true);
    await planPass(h.sq);
    expect(responses()).toBe(1);
    h.sq.setPaused(getPrincipal(h.sq.db, h.sq.ownerId())!, false);
    h.sq.db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(getSetting(h.sq.db, PLAN.principal));
    await planPass(h.sq);
    expect(responses()).toBe(1);
    expect(runQueue(h.sq)).toEqual(['wrk_a2', 'wrk_a3']);
  });

  it('a call cut by a restart is uncertain: never sent again for the ask it served, only when the owner asks again; an answered one is submitted with no new call', async () => {
    const bank = await setup([{ work_id: 'wrk_u', task: 'summarize' }, { work_id: 'wrk_s', task: 'digest' }]);
    await signInThroughCard();
    const at = new Date(h.sq.now()).toISOString();
    h.sq.db.prepare("INSERT INTO plan_calls (id, work_id, task, attempt, route, model, state, prompt_sha256, ask_id, ask_at, started_at) VALUES ('pca_1', 'wrk_u', 'summarize', 1, 'official', 'gpt-test', 'calling', 'x', 'wrk_u', ?, ?)").run(at, at);
    const { planSealer } = await import('../src/plan/store.js');
    h.sq.db.prepare("INSERT INTO plan_calls (id, work_id, task, attempt, route, model, state, prompt_sha256, ask_id, ask_at, playbook_version, reply_sealed, started_at) VALUES ('pca_2', 'wrk_s', 'digest', 1, 'official', 'gpt-test', 'answered', 'y', 'wrk_s', ?, 3, ?, ?)").run(at, planSealer(h.sq).seal('{"title":"D","summary_md":"E"}', 'plan:reply:pca_2'), at);
    await planPass(h.sq);
    expect(responses()).toBe(0);
    expect(h.sq.db.prepare("SELECT state FROM plan_calls WHERE id = 'pca_1'").get()).toEqual({ state: 'uncertain' });
    expect(bank.calls.filter((c) => c.name === 'tensorbank_submit_result').map((c) => c.args.work_id)).toEqual(['wrk_s']);
    expect((await view()).uncertain).toMatchObject([{ work_id: 'wrk_u' }]);
    // The owner asks after seeing it: a new ask, so one more call (QC-b2-rc-8).
    h.clock.advance(1_000);
    await ask(['wrk_u']);
    await planPass(h.sq);
    expect(responses()).toBe(1);
  });

  it('a rejected answer is retried twice with the Bank\'s errors, then the ask ends with its outcome; nothing is set aside (consult M)', async () => {
    const bank = await setup([{ work_id: 'wrk_r', task: 'summarize' }], ['rejected', 'rejected', 'rejected']);
    await signInThroughCard();
    await ask(['wrk_r']);
    await planPass(h.sq);
    expect(responses()).toBe(3);
    expect(JSON.parse(f.requests.filter((r) => r.path === '/v1/responses').at(-1)!.body).input[0].content[0].text).toContain('Cite a record.');
    expect(bank.calls.some((c) => c.name === 'tensorbank_hold_work')).toBe(false);
    expect(runQueue(h.sq)).toEqual([]);
    expect(ended()[0]).toMatchObject({ id: 'wrk_r', status: 'not_done', text: expect.stringMatching(/rejected 3 times/) });
    // Another pass sends nothing more for that ask.
    await planPass(h.sq);
    expect(responses()).toBe(3);
  });

  it('usage limit: the ask waits (not attempted), nothing goes to any other payer, the card says why', async () => {
    await setup([{ work_id: 'wrk_q', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_q']);
    f.set({ responses: 'usage_limit' });
    await planPass(h.sq);
    expect((await view()).state).toMatchObject({ state: 'usage_limit' });
    expect(runQueue(h.sq)).toEqual(['wrk_q']);
    const hosts = new Set(f.requests.map((r) => r.headers.host));
    expect(hosts.size).toBe(1);
  });

  it('W: no call without an ask (the schema requires one); guests reach no Bank work', async () => {
    const bank = await setup([{ work_id: 'wrk_g', task: 'summarize' }]);
    await signInThroughCard();
    expect(() => h.sq.db.prepare("INSERT INTO plan_calls (id, work_id, task, attempt, route, state, prompt_sha256, started_at) VALUES ('pca_n', 'wrk_g', 'summarize', 1, 'official', 'calling', 'x', ?)").run(new Date(h.sq.now()).toISOString())).toThrow(/NOT NULL/);
    const { createAgent } = await import('../src/principals.js');
    createAgent(h.sq.db, h.sq.sealer, { name: 'Visitor', vendor: 'openai', reachability: ['pull'] }, true, { proof: NO_SESSION('fixture'), kind: 'guest', rules: [] });
    for (let i = 0; i < 3; i++) await planPass(h.sq);
    expect(responses()).toBe(0);
    expect(bank.calls).toEqual([]);
  });

  it('the prompt contract is TensorBank\'s own worker\'s (a drift test)', () => {
    const bankSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../../../bank/apps/server/src/openrouter.ts'), 'utf8');
    const body = (src: string) => src.slice(src.indexOf('export function systemPrompt'), src.indexOf("].join('\\n');", src.indexOf('export function systemPrompt'))).split('\n').slice(1).join('\n').trim();
    const ours = fs.readFileSync(path.resolve(import.meta.dirname, '../src/plan/worker.ts'), 'utf8');
    expect(body(ours)).toBe(body(bankSrc));
    expect(systemPrompt({ title: 'T', task: 't', version: 1, instructions: 'I' })).toContain('Reply with the JSON object only.');
  });
});
