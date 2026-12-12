import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type { GrantRule } from '@tensorsquare/policy';
import { getSetting, setSetting } from '../src/db.js';
import { getPrincipal, NO_SESSION } from '../src/principals.js';
import { officialExchange } from '../src/plan/official.js';
import { errorOf, pkce, safeMeta } from '../src/plan/route.js';
import { onLoopback } from '../src/plan/routes.js';
import { MODEL_KEYS, planDir, planSealer } from '../src/plan/store.js';
import { hasTokens, loadTokens } from '../src/plan/tokens.js';
import { askedByOther, askOutcomes, outcomeView, planAfterRestore, planPass, PLAN, RESULT_FIELDS, runQueue } from '../src/plan/worker.js';
import { loadVaultKey } from '../src/vault/vault.js';
import { harness, type Harness } from './helpers.js';
import { fakeBank, SHA, type FakeItem } from './plan/fake-bank.js';
import { fakeOpenAI, planEnv, type FakeOpenAI } from './plan/fake-openai.js';

// Round b2 (QC-b2-5 to QC-b2-37), by class: W whose work, P permissions, T tokens, M paying once and the queue,
// R restore, U journeys, H the helper, S small. Each case fails if its finding comes back.

let h: Harness;
let f: FakeOpenAI;
afterEach(async () => {
  await h?.close();
  await f?.close();
});

async function setup(queue: FakeItem[] = [], verdicts: string[] = [], o: Parameters<typeof fakeBank>[2] = {}, env: Record<string, string> = {}) {
  f = await fakeOpenAI();
  h = await harness({ env: { ...planEnv(f.base), ...env } });
  const bank = fakeBank(queue, verdicts, o);
  (h.sq as unknown as { bank: unknown }).bank = bank;
  return bank;
}
const view = async () => (await h.api('GET', '/api/v1/plan')).body as Record<string, unknown>;
/** The asks that ended, as the card shows them (read from the journal now). */
const ended = () => askOutcomes(h.sq).map((o) => outcomeView(h.sq, o));
const responses = () => f.requests.filter((r) => r.path === '/v1/responses').length;
const tokenCalls = () => f.requests.filter((r) => r.path === '/api/accounts/oauth/token').length;
const owner = () => getPrincipal(h.sq.db, h.sq.ownerId())!;
const planId = () => getSetting(h.sq.db, PLAN.principal)!;
const takes = (bank: ReturnType<typeof fakeBank>) => bank.calls.filter((c) => c.name === 'tensorbank_next_work' && !c.look).map((c) => c.args.work_id);
const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();

async function signInThroughCard() {
  const s = await h.api('POST', '/api/v1/plan/sign-in');
  expect(s.status, JSON.stringify(s.body)).toBe(200);
  const url = new URL(s.body.url as string);
  const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
  const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
  expect((await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`)).status).toBe(200);
  await planPass(h.sq);
}
async function laptopSignIn() {
  const { verifier, challenge } = pkce();
  const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=n&challenge=${challenge}`)).json()) as { code: string }).code;
  return officialExchange(h.sq, { kind: 'code', attempt: 'pla_x', code, verifier, client_id: 'oaiapp_test', nonce: 'n', redirect_uri: 'http://127.0.0.1:1/auth/callback' });
}
async function ask(ids: string[]) {
  expect((await h.api('POST', '/api/v1/plan/run', { work_ids: ids })).body).toMatchObject({ accepted: ids });
}
const fromApp = (review_state = 'unreviewed') => [{ record_id: 'rec_app', source: 'some-app', origin: 'agent', review_state, body: 'saved by an app' }];

describe('W: whose work the plan does', () => {
  it('QC-b2-8: a bot\'s librarian ask is never done by itself, and never taken; the owner can do it now', async () => {
    const bank = await setup([{ work_id: 'wrk_lib', task: 'librarian', params: { request_id: 'lib_1', principal_id: 'prn_bot', bot: 'Bot', topic: 't' } }]);
    await signInThroughCard();
    await planPass(h.sq);
    expect(responses()).toBe(0);
    expect(takes(bank)).toEqual([]);
    await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_lib'] });
    await planPass(h.sq);
    expect(responses()).toBe(1);
  });

  it('QC-b2-9: work driven by an app\'s save waits for the owner, confirmed or not (nothing runs by itself)', async () => {
    expect(askedByOther({ records: fromApp() })).toBe(true);
    // Confirmed by a source rule is still an app's write (QC-b2-rc-2).
    expect(askedByOther({ records: fromApp('confirmed') })).toBe(true);
    const bank = await setup([{ work_id: 'wrk_dg', task: 'digest', records: fromApp() }]);
    await signInThroughCard();
    await planPass(h.sq);
    expect(responses()).toBe(0);
    expect(takes(bank)).toEqual([]);
  });
});

describe('P: permissions', () => {
  it('QC-b2-7: the worker\'s Bank calls pass the gateway\'s checks: an owner\'s deny of TensorBank stops them all', async () => {
    const bank = await setup([{ work_id: 'wrk_a', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_a']);
    const deny: GrantRule = { effect: 'deny', action: 'tag:bank' as GrantRule['action'], target: '*' };
    h.sq.patchAgent(owner(), planId(), { rules: [...getPrincipal(h.sq.db, planId())!.rules, deny] }, { proof: NO_SESSION('fixture') });
    await planPass(h.sq);
    expect(bank.calls).toEqual([]);
    expect(responses()).toBe(0);
    // The ask ends with the reason (a refusal by the owner's own rules never waits).
    expect(ended()[0]).toMatchObject({ id: 'wrk_a', status: 'not_done', text: expect.stringMatching(/may not (use|save to) TensorBank/) });
  });

  it('QC-b2-28: the built-in assistant never gets a key or an app sign-in, and a key made for it is refused', async () => {
    await setup();
    await signInThroughCard();
    expect((await h.api('POST', `/api/v1/agents/${planId()}/rotate-key`)).status).toBe(403);
    const { rotateAgentKey } = await import('../src/principals.js');
    expect(() => rotateAgentKey(h.sq.db, planId(), NO_SESSION('fixture'))).toThrow();
    // A key planted for it (an older build's, say) signs nothing in.
    const { sha256hex } = await import('@tensorsquare/contracts');
    h.sq.db.prepare('INSERT INTO agent_keys (id, principal_id, key_hash, created_at) VALUES (?, ?, ?, ?)').run('key_planted', planId(), sha256hex(`tsak_${'p'.repeat(40)}`), new Date().toISOString());
    const { authenticateAgentKey } = await import('../src/principals.js');
    expect(authenticateAgentKey(h.sq.db, `tsak_${'p'.repeat(40)}`)).toBeNull();
  });

  it('QC-b2-24: without history, nothing that widens the plan takes effect; stopping and signing out still work', async () => {
    await setup();
    await signInThroughCard();
    const j = h.sq.journal as unknown as { append: (e: unknown) => void };
    const real = j.append.bind(j);
    j.append = () => {
      throw new Error('history unavailable');
    };
    try {
      expect((await h.api('PUT', '/api/v1/plan', { background: true, tasks: ['summarize'] })).status).not.toBe(200);
      expect(getSetting(h.sq.db, PLAN.background)).not.toBe('1');
      expect((await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_x'] })).status).not.toBe(200);
      expect(getSetting(h.sq.db, PLAN.run) ?? '[]').toBe('[]');
      expect((await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).status).not.toBe(200);
      expect((await h.api('PUT', '/api/v1/plan', { background: false })).status).toBe(200);
      expect((await h.api('POST', '/api/v1/plan/sign-out')).status).toBe(200);
    } finally {
      j.append = real;
    }
  });
});

describe('T: tokens', () => {
  it('QC-b2-5: a helper key alone hands over nothing: only for an attempt the owner started with a fresh proof, bound to one helper, once', async () => {
    await setup();
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    const key1 = (await h.api('POST', '/api/v1/helpers', { name: 'PC one', agent_ids: [a.id] })).body.key as string;
    const key2 = (await h.api('POST', '/api/v1/helpers', { name: 'PC two', agent_ids: [a.id] })).body.key as string;
    const pc = await laptopSignIn();
    const up = (key: string, attempt: string | null) => fetch(`${h.base}/api/helper/v1/plan/credentials`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...(attempt ? { attempt } : {}), refresh_token: pc.refresh_token, client_id: 'oaiapp_test' }) });
    expect((await up(key1, null)).status).toBe(400);
    expect((await up(key1, `pla_${'z'.repeat(26)}`)).status).toBe(409);
    stale();
    expect((await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).status).toBe(403);
    h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
    const attempt = (await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).body.attempt as string;
    expect(attempt).toMatch(/^pla_/);
    // The first helper to ask is bound to it; the other is not given it and can't use it.
    expect(((await (await fetch(`${h.base}/api/helper/v1/plan`, { headers: { authorization: `Bearer ${key1}` } })).json()) as { attempt: string }).attempt).toBe(attempt);
    expect(((await (await fetch(`${h.base}/api/helper/v1/plan`, { headers: { authorization: `Bearer ${key2}` } })).json()) as { attempt: string | null }).attempt).toBeNull();
    expect((await up(key2, attempt)).status).toBe(409);
    expect((await up(key1, attempt)).status).toBe(200);
    // Once.
    expect((await up(key1, attempt)).status).toBe(409);
  });

  it('QC-b2-6: an import is verified by OpenAI\'s ID token and confirmed by the owner before work; another account on refresh stops', async () => {
    await setup([{ work_id: 'wrk_a', task: 'summarize' }]);
    await ask(['wrk_a']);
    const pc = await laptopSignIn();
    const attempt = (await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).body.attempt as string;
    // What the uploader claims (scopes, an ID token) is not used.
    expect((await h.api('POST', '/api/v1/plan/credentials', { attempt, refresh_token: pc.refresh_token, client_id: 'oaiapp_test', id_token: 'x.y.z', scopes: ['chatgpt.tokens.use.direct'] })).status).toBe(200);
    await planPass(h.sq);
    expect(responses()).toBe(0);
    expect(await view()).toMatchObject({ signed_in: false, confirm: { attempt, account: 'owner@example.com' } });
    expect(loadTokens(h.sq)).toMatchObject({ account_sub: 'user-1', confirm_attempt: attempt });
    await h.api('POST', '/api/v1/plan/confirm', { attempt, use: true });
    await planPass(h.sq);
    expect(responses()).toBe(1);
    // A refresh that names another account ends the sign-in.
    f.set({ sub: 'someone-else' });
    const t = loadTokens(h.sq)!;
    const { saveTokens } = await import('../src/plan/tokens.js');
    saveTokens(h.sq, { ...t, expires_at_ms: h.sq.now() });
    (h.sq as unknown as { bank: ReturnType<typeof fakeBank> }).bank.queue.push({ work_id: 'wrk_b', task: 'summarize' });
    await ask(['wrk_b']);
    await planPass(h.sq);
    expect(hasTokens(h.sq)).toBe(false);
    expect(responses()).toBe(1);
  });

  it('QC-b2-6: an import whose refresh names no account is not used', async () => {
    await setup();
    const pc = await laptopSignIn();
    const attempt = (await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).body.attempt as string;
    await h.api('POST', '/api/v1/plan/credentials', { attempt, refresh_token: pc.refresh_token, client_id: 'oaiapp_test' });
    f.set({ refreshOmitsIdentity: true });
    await planPass(h.sq);
    expect(hasTokens(h.sq)).toBe(false);
    expect(h.sq.db.prepare('SELECT state FROM plan_attempts WHERE id = ?').get(attempt)).toEqual({ state: 'failed' });
  });

  it('QC-b2-13, QC-b2-34: one hand-off per attempt; none adopted while another process holds the token lock; one cut mid-exchange is never sent again', async () => {
    await setup();
    const pc = await laptopSignIn();
    const attempt = (await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).body.attempt as string;
    expect((await h.api('POST', '/api/v1/plan/credentials', { attempt, refresh_token: pc.refresh_token, client_id: 'oaiapp_test' })).status).toBe(200);
    expect((await h.api('POST', '/api/v1/plan/credentials', { attempt, refresh_token: pc.refresh_token, client_id: 'oaiapp_test' })).status).toBe(409);
    h.sq.db.prepare("INSERT INTO plan_lock (name, holder, until_ms, gen) VALUES ('token', 'another-process', ?, 1)").run(h.sq.now() + 60_000);
    const before = tokenCalls();
    await planPass(h.sq);
    expect(tokenCalls()).toBe(before);
    expect(fs.readdirSync(planDir(h.sq)).some((x) => x.startsWith('incoming-'))).toBe(true);
    // Another process died mid-exchange: failed, and the hand-off never sent again.
    h.sq.db.prepare("DELETE FROM plan_lock WHERE name = 'token'").run();
    h.sq.db.prepare("UPDATE plan_attempts SET state = 'exchanging' WHERE id = ?").run(attempt);
    await planPass(h.sq);
    expect(tokenCalls()).toBe(before);
    expect(h.sq.db.prepare('SELECT state, error FROM plan_attempts WHERE id = ?').get(attempt)).toEqual({ state: 'failed', error: 'interrupted' });
    expect(fs.readdirSync(planDir(h.sq)).some((x) => x.startsWith('incoming-'))).toBe(false);
  });

  it('QC-b2-23: sign-out ends every pending sign-in: a device approval or a staged code arriving later signs nothing in', async () => {
    await setup();
    await h.api('PUT', '/api/v1/plan', { route: 'codex', acknowledge_risk: true });
    const dev = (await h.api('POST', '/api/v1/plan/sign-in')).body.attempt as string;
    await planPass(h.sq);
    expect(h.sq.db.prepare('SELECT state FROM plan_attempts WHERE id = ?').get(dev)).toEqual({ state: 'device_waiting' });
    await h.api('POST', '/api/v1/plan/sign-out');
    f.set({ deviceApproved: true });
    await planPass(h.sq);
    await planPass(h.sq);
    expect(hasTokens(h.sq)).toBe(false);
    expect(h.sq.db.prepare('SELECT state FROM plan_attempts WHERE id = ?').get(dev)).toEqual({ state: 'cancelled' });
    // And a cancel on the card ends one too.
    const again = (await h.api('POST', '/api/v1/plan/sign-in')).body.attempt as string;
    expect((await h.api('POST', `/api/v1/plan/sign-in/${again}/cancel`)).status).toBe(200);
    await planPass(h.sq);
    expect(hasTokens(h.sq)).toBe(false);
  });

  it('QC-b2-30: a worker that lost its work lock sends nothing more', async () => {
    const bank = await setup([{ work_id: 'wrk_a', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_a']);
    bank.state.onTake = () => h.sq.db.prepare("UPDATE plan_lock SET holder = 'another-process', until_ms = ? WHERE name = 'work'").run(h.sq.now() + 120_000);
    await planPass(h.sq);
    expect(responses()).toBe(0);
  });

  it('QC-b2-29: a missing vault key is never replaced while plan secrets are sealed under it', async () => {
    await setup();
    await signInThroughCard();
    fs.rmSync(path.join(h.sq.config.secretsDir, 'vault.key'));
    expect(() => loadVaultKey(h.sq.config.secretsDir, h.sq.db, {})).toThrow(/missing/);
    expect(fs.existsSync(path.join(h.sq.config.secretsDir, 'vault.key'))).toBe(false);
  });
});

describe('M: paying once, and the queue', () => {
  it('QC-b2-15: an answer cut short may have used the plan: uncertain, its ask ended, not sent again', async () => {
    await setup([{ work_id: 'wrk_c', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_c']);
    f.set({ responses: 'cut' });
    await planPass(h.sq);
    expect(h.sq.db.prepare("SELECT state FROM plan_calls WHERE work_id = 'wrk_c'").get()).toEqual({ state: 'uncertain' });
    f.set({ responses: 'ok' });
    setSetting(h.sq.db, PLAN.retryAt, '');
    await planPass(h.sq);
    expect(responses()).toBe(1);
  });

  it('QC-b2-16: an item withdrawn between attempts, or the model changed before sending, sends nothing more', async () => {
    const bank = await setup([{ work_id: 'wrk_w', task: 'summarize' }], ['rejected']);
    await signInThroughCard();
    await ask(['wrk_w']);
    // Withdrawn in the Bank once the first answer was rejected: the gate's look finds it gone before the retry.
    const real = bank.callTool;
    bank.callTool = async (...a: Parameters<typeof real>) => {
      const out = await real(...a);
      if (a[1] === 'tensorbank_submit_result') bank.queue.splice(0, 1);
      return out;
    };
    await planPass(h.sq);
    expect(responses()).toBe(1);
    expect(ended()[0]).toMatchObject({ id: 'wrk_w', status: 'not_done', text: expect.stringMatching(/withdrawn/) });
    bank.callTool = real;
    // The owner names another model while an item is being taken: nothing is sent with the old one; the ask waits.
    bank.queue.push({ work_id: 'wrk_v', task: 'summarize' });
    await ask(['wrk_v']);
    bank.state.onTake = () => setSetting(h.sq.db, MODEL_KEYS.model, JSON.stringify({ key: JSON.parse(getSetting(h.sq.db, MODEL_KEYS.signin)!).key, name: 'gpt-other' }));
    await planPass(h.sq);
    expect(responses()).toBe(1);
    expect(runQueue(h.sq)).toEqual(['wrk_v']);
  });

  it('QC-b2-17: nothing is taken from the Bank before the plan is ready (no wait, under the cap, a model)', async () => {
    const bank = await setup([{ work_id: 'wrk_s', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_s']);
    setSetting(h.sq.db, PLAN.retryAt, String(h.sq.now() + 600_000));
    await planPass(h.sq);
    await planPass(h.sq);
    expect(bank.calls).toEqual([]);
    expect(bank.held.size).toBe(0);
    expect(runQueue(h.sq)).toEqual(['wrk_s']);
  });

  it('QC-b2-18: after a quota error no call and no refresh until the wait ends; an idle plan never refreshes', async () => {
    await setup([{ work_id: 'wrk_q', task: 'summarize' }]);
    await signInThroughCard();
    const { saveTokens } = await import('../src/plan/tokens.js');
    saveTokens(h.sq, { ...loadTokens(h.sq)!, expires_at_ms: h.sq.now() });
    const idle = tokenCalls();
    await planPass(h.sq);
    await planPass(h.sq);
    expect(tokenCalls()).toBe(idle);
    await ask(['wrk_q']);
    f.set({ responses: 'usage_limit', retryAfter: '600' });
    await planPass(h.sq);
    expect(responses()).toBe(1);
    const after = tokenCalls();
    await planPass(h.sq);
    await planPass(h.sq);
    expect(responses()).toBe(1);
    expect(tokenCalls()).toBe(after);
    expect((await view()).retry_at).toBeTruthy();
  });

  it('QC-b2-18 (sibling): a device sign-in is polled no faster than OpenAI\'s interval', async () => {
    await setup();
    await h.api('PUT', '/api/v1/plan', { route: 'codex', acknowledge_risk: true });
    await h.api('POST', '/api/v1/plan/sign-in');
    await planPass(h.sq);
    const polls = () => f.requests.filter((r) => r.path === '/api/accounts/deviceauth/token').length;
    await planPass(h.sq);
    await planPass(h.sq);
    await planPass(h.sq);
    // Not before OpenAI's interval from the start, in any process (QC-b2-rc-20: kept with the grant).
    expect(polls()).toBe(0);
    h.clock.advance(2_100);
    await planPass(h.sq);
    await planPass(h.sq);
    expect(polls()).toBe(1);
    h.clock.advance(2_100);
    await planPass(h.sq);
    expect(polls()).toBe(2);
  });

  it('QC-b2-19: an ask not yet attempted is kept (here, at the cap); a full list refuses, never cuts', async () => {
    await setup([{ work_id: 'wrk_m', task: 'summarize' }, { work_id: 'wrk_n', task: 'summarize' }]);
    await signInThroughCard();
    await h.api('PUT', '/api/v1/plan', { hourly_cap: 1 });
    const r = await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_m', 'wrk_n'] });
    expect(r.body).toMatchObject({ accepted: ['wrk_m', 'wrk_n'] });
    await planPass(h.sq);
    await planPass(h.sq);
    expect(responses()).toBe(1);
    // At the cap the second ask stays asked.
    expect((await view()).queued).toEqual(['wrk_n']);
    setSetting(h.sq.db, PLAN.run, JSON.stringify(Array.from({ length: 50 }, (_, i) => `wrk_f${i}`)));
    const full = await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_over'] });
    expect(full.body).toMatchObject({ refused: ['wrk_over'] });
  });

  it('QC-b2-20, QC-b2-21: a kept answer survives a Bank that doesn\'t answer, then goes under the playbook it was made with', async () => {
    const bank = await setup([{ work_id: 'wrk_k', task: 'digest' }]);
    await signInThroughCard();
    const at = new Date(h.sq.now()).toISOString();
    h.sq.db
      .prepare("INSERT INTO plan_calls (id, work_id, task, attempt, route, model, state, prompt_sha256, ask_id, ask_at, playbook_version, playbook_sha256, reply_sealed, started_at) VALUES ('pca_k', 'wrk_k', 'digest', 1, 'official', 'gpt-test', 'answered', 'y', 'wrk_k', ?, 2, ?, ?, ?)")
      .run(at, 'b'.repeat(64), planSealer(h.sq).seal('{"title":"D","summary_md":"E"}', 'plan:reply:pca_k'), at);
    bank.state.down = true;
    await planPass(h.sq);
    expect(h.sq.db.prepare("SELECT state, reply_sealed IS NOT NULL AS kept FROM plan_calls WHERE id = 'pca_k'").get()).toEqual({ state: 'answered', kept: 1 });
    bank.state.down = false;
    await planPass(h.sq);
    expect(bank.calls.find((c) => c.name === 'tensorbank_submit_result')!.args).toMatchObject({ work_id: 'wrk_k', playbook_version: 2, playbook_sha256: 'b'.repeat(64) });
    expect(h.sq.db.prepare("SELECT state FROM plan_calls WHERE id = 'pca_k'").get()).toEqual({ state: 'submitted' });
    expect(responses()).toBe(0);
  });

  it('QC-b2-22: a voice distillation is submitted with its own fields; every field the Bank\'s submit takes is one the plan keeps', async () => {
    const bank = await setup([{ work_id: 'wrk_v', task: 'voice-distill' }]);
    f.set({ replyText: '{"title":"Voice","summary_md":"S","guide_md":"# Guide","rules":[{"text":"Short.","kind":"do","status":"tentative","evidence":[]}],"exemplars":[]}' });
    await signInThroughCard();
    await ask(['wrk_v']);
    await planPass(h.sq);
    expect(responses()).toBe(1);
    expect(bank.calls.find((c) => c.name === 'tensorbank_submit_result')!.args).toMatchObject({ guide_md: '# Guide', playbook_sha256: SHA });
    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../../bank/apps/server/src/mcp/server.ts'), 'utf8');
    const at = src.search(/'tensorbank_submit_result',\r?\n\s+\{/);
    expect(at).toBeGreaterThan(0);
    const block = src.slice(at, src.indexOf('annotations:', at));
    const fields = [...block.matchAll(/^ {8}([a-z_]+): z/gm)].map((m) => m[1]!);
    expect(fields.length).toBeGreaterThan(5);
    for (const k of fields) if (!['work_id', 'playbook_version', 'playbook_sha256', 'model', 'effort'].includes(k)) expect(RESULT_FIELDS as readonly string[]).toContain(k);
  });
});

describe('R: restore', () => {
  it('QC-b2-25, QC-b2-26: after a restore no old sign-in, call, ask or lock acts; the card says signed out after a restore', async () => {
    await setup();
    await h.api('PUT', '/api/v1/plan', { route: 'codex', acknowledge_risk: true });
    await h.api('POST', '/api/v1/plan/sign-in');
    await planPass(h.sq);
    const at = new Date(h.sq.now()).toISOString();
    h.sq.db.prepare("INSERT INTO plan_calls (id, work_id, task, attempt, route, model, state, prompt_sha256, ask_id, ask_at, reply_sealed, started_at) VALUES ('pca_r', 'wrk_r', 'digest', 1, 'codex', 'm', 'answered', 'y', 'wrk_r', ?, 'sealed', ?)").run(at, at);
    h.sq.db.prepare("INSERT INTO plan_calls (id, work_id, task, attempt, route, model, state, prompt_sha256, ask_id, ask_at, started_at) VALUES ('pca_c', 'wrk_c', 'digest', 1, 'codex', 'm', 'calling', 'y', 'wrk_c', ?, ?)").run(at, at);
    setSetting(h.sq.db, PLAN.run, '["wrk_r"]');
    setSetting(h.sq.db, PLAN.outcomes, JSON.stringify([{ id: 'wrk_o', work_id: 'wrk_o', task: 'digest', status: 'done', text: 'Done with your plan.', at }]));
    h.sq.db.prepare("INSERT INTO plan_lock (name, holder, until_ms, gen) VALUES ('work', 'old', ?, 3)").run(h.sq.now() + 60_000);
    planAfterRestore(h.sq);
    planAfterRestore(h.sq);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM plan_attempts').get() as { n: number }).n).toBe(0);
    expect(h.sq.db.prepare("SELECT state, error, reply_sealed FROM plan_calls WHERE id IN ('pca_r', 'pca_c') ORDER BY id").all()).toEqual([
      { state: 'failed', error: 'restored', reply_sealed: null },
      { state: 'failed', error: 'restored', reply_sealed: null },
    ]);
    expect(getSetting(h.sq.db, PLAN.run)).toBe('[]');
    expect(getSetting(h.sq.db, PLAN.outcomes)).toBe('[]');
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM plan_lock').get() as { n: number }).n).toBe(0);
    f.set({ deviceApproved: true });
    await planPass(h.sq);
    expect(hasTokens(h.sq)).toBe(false);
    expect(await view()).toMatchObject({ restored: true, signed_in: false });
  });
});

describe('U: the journeys', () => {
  it('QC-b2-10: the card warns when OpenRouter (paid) would take a task of an item shown, and one click keeps it for the plan', async () => {
    const bank = await setup([{ work_id: 'wrk_d', task: 'digest' }, { work_id: 'wrk_s', task: 'summarize' }], [], { openRouter: { enabled: true, has_key: true } });
    await signInThroughCard();
    expect(((await view()).bank as { overlap: string[] }).overlap).toEqual(['digest', 'summarize']);
    expect((await h.api('POST', '/api/v1/plan/route-only', { task: 'digest' })).status).toBe(200);
    expect(bank.routes.get('digest')).toEqual([planId()]);
    expect((await view()).bank).toMatchObject({ overlap: ['summarize'], plan_only: ['digest'] });
  });

  it('QC-b2-rc3-2: with read limits on the plan\'s TensorBank connection, "Only my plan" is refused with the reason and the warning stays', async () => {
    const bank = await setup([{ work_id: 'wrk_d', task: 'digest' }], [], { openRouter: { enabled: true, has_key: true } });
    await signInThroughCard();
    bank.limits.set(planId(), JSON.stringify([{ kind: 'project', value: 'private' }]));
    expect((await view()).bank).toMatchObject({ overlap: ['digest'], limits: 'limited' });
    const r = await h.api('POST', '/api/v1/plan/route-only', { task: 'digest' });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/read limits/);
    expect(bank.routes.get('digest')).toBeUndefined();
    // Even routed to the plan alone by hand, the card doesn't claim it is kept for the plan while the limits stand.
    bank.routes.set('digest', [planId()]);
    expect((await view()).bank).toMatchObject({ overlap: ['digest'], plan_only: [] });
  });

  it('QC-b2-11: an import that is confirmed finds the plan\'s models; a failed look is tried again', async () => {
    await setup();
    const pc = await laptopSignIn();
    const attempt = (await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).body.attempt as string;
    await h.api('POST', '/api/v1/plan/credentials', { attempt, refresh_token: pc.refresh_token, client_id: 'oaiapp_test' });
    await planPass(h.sq);
    await h.api('POST', '/api/v1/plan/confirm', { attempt, use: true });
    await planPass(h.sq);
    expect(await view()).toMatchObject({ signed_in: true, models: ['gpt-test'], model: 'gpt-test', model_source: 'default' });
    setSetting(h.sq.db, MODEL_KEYS.models, 'null');
    setSetting(h.sq.db, PLAN.modelsTriedAt, '0');
    (h.sq as unknown as { bank: ReturnType<typeof fakeBank> }).bank.queue.push({ work_id: 'wrk_a', task: 'summarize' });
    await planPass(h.sq);
    expect((await view()).models).toEqual(['gpt-test']);
  });

  it('QC-b2-12: the card lists pending items to do now; each ask ends with how it went', async () => {
    const bank = await setup([{ work_id: 'wrk_p', task: 'answer' }, { work_id: 'wrk_fx', task: 'summarize', fixture: true }]);
    await signInThroughCard();
    expect(((await view()).bank as { pending: { work_id: string }[] }).pending.map((p) => p.work_id)).toEqual(['wrk_p']);
    // Only recorded: the Bank isn't asked by the run endpoint (consult M).
    expect((await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_p', 'wrk_gone'] })).body).toMatchObject({ accepted: ['wrk_p', 'wrk_gone'], refused: [] });
    expect(bank.calls).toEqual([]);
    await planPass(h.sq);
    expect(responses()).toBe(1);
    await planPass(h.sq);
    expect(runQueue(h.sq)).toEqual([]);
    expect(ended().map((o) => [o.id, o.status === 'done'])).toEqual([
      ['wrk_gone', false],
      ['wrk_p', true],
    ]);
    expect(ended()[0]!.text).toMatch(/isn’t offering it now/);
  });

  it('QC-b2-35: a call that works ends the error the card showed', async () => {
    await setup([{ work_id: 'wrk_a', task: 'summarize' }, { work_id: 'wrk_b', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_a', 'wrk_b']);
    f.set({ responses: 'admission_503' });
    await planPass(h.sq);
    expect((await view()).state).toMatchObject({ state: 'unavailable' });
    f.set({ responses: 'ok' });
    setSetting(h.sq.db, PLAN.retryAt, '');
    await planPass(h.sq);
    expect((await view()).state).toMatchObject({ state: 'ok' });
  });

  it('QC-b2-31: local means the deployment\'s own loopback address, as a container publishes it; a forwarded request never is', async () => {
    await setup();
    const req = (host: string, peer: string, headers: Record<string, string> = {}) =>
      ({ get: (k: string) => (k.toLowerCase() === 'host' ? host : headers[k.toLowerCase()]), socket: { remoteAddress: peer } }) as unknown as Request;
    const host = new URL(h.sq.config.publicUrl).host;
    expect(onLoopback(h.sq, req(host, '172.17.0.1'))).toBe(true);
    expect(onLoopback(h.sq, req(host, '127.0.0.1', { 'x-forwarded-for': '203.0.113.9' }))).toBe(false);
    expect(onLoopback(h.sq, req('127.0.0.1:1', '127.0.0.1'))).toBe(false);
    await h.close();
    await f.close();
    f = await fakeOpenAI();
    h = await harness({ env: { ...planEnv(f.base), TS_PUBLIC_URL: 'https://square.example.test' }, noOwner: true });
    expect(onLoopback(h.sq, req(new URL(h.base).host, '127.0.0.1'))).toBe(false);
  });
});

describe('H: the helper', () => {
  it('QC-b2-27, QC-b2-32: no redirect is followed with a sign-in; the callback listener is held from the start, inside the error handling', () => {
    const ps = fs.readFileSync(path.resolve(import.meta.dirname, '../src/helper/helper.ps1'), 'utf8');
    const block = ps.slice(ps.indexOf("$args[0] -eq 'plan-signin'"), ps.indexOf('# One helper per Windows user'));
    const calls = block.split('\n').filter((l) => l.includes('Invoke-RestMethod'));
    expect(calls.length).toBe(3);
    for (const l of calls) expect(l).toContain('-MaximumRedirection 0');
    expect(block).not.toContain('HttpListener');
    const made = block.indexOf('$listener = $null');
    expect(made).toBeGreaterThan(0);
    expect(block.indexOf('try {', made)).toBeLessThan(block.indexOf('$listener.Start()'));
    expect(block).toContain("[string]$ack.attempt -ceq $attempt");
  });
});

describe('S: small', () => {
  it('QC-b2-33: a token-shaped request id or error code is never kept', async () => {
    await setup([{ work_id: 'wrk_a', task: 'summarize' }]);
    expect(safeMeta('req_123')).toBe('req_123');
    expect(safeMeta(`sk-${'A1b2'.repeat(8)}`)).toBeNull();
    expect(errorOf({ status: 400, headers: { 'x-request-id': `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}` }, text: JSON.stringify({ error: { code: `tbat_${'x'.repeat(30)}` } }) })).toEqual({ code: null, requestId: null });
    await signInThroughCard();
    await ask(['wrk_a']);
    f.set({ requestIdHeader: `sk-proj-${'Q9w8E7r6'.repeat(4)}` });
    await planPass(h.sq);
    expect(h.sq.db.prepare("SELECT request_id FROM plan_calls WHERE work_id = 'wrk_a'").get()).toEqual({ request_id: null });
  });

  it('QC-b2-36: finished journal rows go after 30 days and ended attempts after a day; unresolved ones stay', async () => {
    await setup();
    const old = new Date(h.sq.now() - 31 * 86_400_000).toISOString();
    for (const [id, state] of [['pca_1', 'submitted'], ['pca_2', 'failed'], ['pca_3', 'answered']] as const) {
      h.sq.db.prepare("INSERT INTO plan_calls (id, work_id, task, attempt, route, model, state, prompt_sha256, ask_id, ask_at, started_at) VALUES (?, 'wrk_o', 'digest', 1, 'official', 'm', ?, 'x', 'wrk_o', ?, ?)").run(id, state, old, old);
    }
    h.sq.db.prepare("INSERT INTO plan_attempts (id, route, state, created_ms, expires_ms) VALUES ('pla_old', 'official', 'expired', ?, ?)").run(h.sq.now() - 2 * 86_400_000, h.sq.now() - 2 * 86_400_000);
    await planPass(h.sq);
    expect(h.sq.db.prepare('SELECT id FROM plan_calls').all()).toEqual([{ id: 'pca_3' }]);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM plan_attempts').get() as { n: number }).n).toBe(0);
  });

  it('QC-b2-37: the fake OpenAI refuses a wrong PKCE verifier, a revoked family and a dead access token', async () => {
    await setup();
    const { challenge } = pkce();
    const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=n&challenge=${challenge}`)).json()) as { code: string }).code;
    await expect(officialExchange(h.sq, { kind: 'code', attempt: 'pla_x', code, verifier: pkce().verifier, client_id: 'oaiapp_test', nonce: 'n', redirect_uri: 'http://127.0.0.1:1/auth/callback' })).rejects.toMatchObject({ state: 'sign_in_again' });
    const t = await laptopSignIn();
    const { official } = await import('../src/plan/official.js');
    expect((await official.signOut(h.sq, t)).remoteRevoked).toBe(true);
    await expect(official.refresh(h.sq, t)).rejects.toMatchObject({ state: 'sign_in_again' });
    await expect(official.models(h.sq, t)).rejects.toMatchObject({ state: 'sign_in_again' });
    await expect(official.models(h.sq, { ...t, access_token: 'at_made_up' })).rejects.toMatchObject({ state: 'sign_in_again' });
  });
});

