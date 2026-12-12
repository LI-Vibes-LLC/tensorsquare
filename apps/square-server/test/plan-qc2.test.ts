import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { getSetting, setSetting } from '../src/db.js';
import { codex, codexDevicePoll, codexDeviceStart } from '../src/plan/codex.js';
import { official } from '../src/plan/official.js';
import { onLoopback } from '../src/plan/routes.js';
import { pkce } from '../src/plan/route.js';
import { effectiveModel, MODEL_KEYS, planDir } from '../src/plan/store.js';
import { clearTokens, hasTokens, loadTokens, saveTokens } from '../src/plan/tokens.js';
import { askOutcomes, outcomeView, planPass, PLAN, runQueue, SUBMIT_LIMITS } from '../src/plan/worker.js';
import { writeStatus } from '../src/plan/status.js';
import { harness, type Harness } from './helpers.js';
import { fakeBank, type FakeItem } from './plan/fake-bank.js';
import { fakeOpenAI, planEnv, type FakeOpenAI } from './plan/fake-openai.js';
import { bankModule } from './plan/real-bank.js';

// Round b2-rc (overnight cycle 1), the cases that don't depend on what the Bank hands out (those are in
// plan-real-bank.test.ts): T, M, P, U and S. Each fails if its finding comes back.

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
const tokenCalls = () => f.requests.filter((r) => r.path === '/api/accounts/oauth/token').length;
async function signInThroughCard() {
  const s = await h.api('POST', '/api/v1/plan/sign-in');
  const url = new URL(s.body.url as string);
  const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
  const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
  expect((await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`)).status).toBe(200);
  await planPass(h.sq);
}
const ask = async (ids: string[]) => expect((await h.api('POST', '/api/v1/plan/run', { work_ids: ids })).body).toMatchObject({ accepted: ids });

describe('T: tokens', () => {
  it('QC-b2-rc-3: a token set swapped for an unconfirmed import before sending sends nothing', async () => {
    const bank = await setup([{ work_id: 'wrk_a', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_a']);
    // Another process adopts an import meanwhile: the active file now waits for the owner's confirmation.
    bank.state.onTake = () => saveTokens(h.sq, { ...loadTokens(h.sq)!, confirm_attempt: `pla_${'c'.repeat(26)}` });
    await planPass(h.sq);
    expect(responses()).toBe(0);
  });

  it('QC-b2-rc-4: choosing another route signs the old one out', async () => {
    await setup([{ work_id: 'wrk_a', task: 'summarize' }]);
    await signInThroughCard();
    expect((await h.api('PUT', '/api/v1/plan', { route: 'codex', acknowledge_risk: true })).status).toBe(200);
    await planPass(h.sq);
    expect(hasTokens(h.sq)).toBe(false);
  });

  it('QC-b2-rc-7: a refresh whose token lock was lost meanwhile never writes over its successor', async () => {
    await setup([{ work_id: 'wrk_a', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_a']);
    const before = loadTokens(h.sq)!;
    saveTokens(h.sq, { ...before, expires_at_ms: h.sq.now() });
    const real = official.refresh;
    official.refresh = async (sq, t) => {
      const out = await real(sq, t);
      h.sq.db.prepare("UPDATE plan_lock SET holder = 'another-process', gen = gen + 1, until_ms = ? WHERE name = 'token'").run(h.sq.now() + 60_000);
      return out;
    };
    try {
      await planPass(h.sq);
    } finally {
      official.refresh = real;
    }
    expect(loadTokens(h.sq)!.refresh_token).toBe(before.refresh_token);
    expect(responses()).toBe(0);
  });

  it('QC-b2-rc-36, rc-20: a device grant lives in the plan folder, not square.db, with its next poll', async () => {
    await setup();
    await h.api('PUT', '/api/v1/plan', { route: 'codex', acknowledge_risk: true });
    const id = (await h.api('POST', '/api/v1/plan/sign-in')).body.attempt as string;
    await planPass(h.sq);
    expect(h.sq.db.prepare('SELECT state, device_sealed FROM plan_attempts WHERE id = ?').get(id)).toEqual({ state: 'device_waiting', device_sealed: null });
    expect(fs.existsSync(path.join(planDir(h.sq), `device-${id}.v1`))).toBe(true);
    await h.api('POST', '/api/v1/plan/sign-out');
    expect(fs.existsSync(path.join(planDir(h.sq), `device-${id}.v1`))).toBe(false);
  });

  it('QC-b2-rc-6, rc-41: a hand-off past its deadline is never exchanged; a second account waiting ends the first', async () => {
    await setup();
    const laptop = async () => {
      const { verifier, challenge } = pkce();
      const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=n&challenge=${challenge}`)).json()) as { code: string }).code;
      const { officialExchange } = await import('../src/plan/official.js');
      return officialExchange(h.sq, { kind: 'code', attempt: 'pla_x', code, verifier, client_id: 'oaiapp_test', nonce: 'n', redirect_uri: 'http://127.0.0.1:1/auth/callback' });
    };
    const one = (await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).body.attempt as string;
    await h.api('POST', '/api/v1/plan/credentials', { attempt: one, refresh_token: (await laptop()).refresh_token, client_id: 'oaiapp_test' });
    // Past its deadline (set directly: moving the clock would also age history past its custody bound).
    h.sq.db.prepare('UPDATE plan_attempts SET expires_ms = ? WHERE id = ?').run(h.sq.now() - 1, one);
    const calls = tokenCalls();
    await planPass(h.sq);
    expect(tokenCalls()).toBe(calls);
    expect(h.sq.db.prepare('SELECT state FROM plan_attempts WHERE id = ?').get(one)).toEqual({ state: 'expired' });
    const a = (await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).body.attempt as string;
    await h.api('POST', '/api/v1/plan/credentials', { attempt: a, refresh_token: (await laptop()).refresh_token, client_id: 'oaiapp_test' });
    await planPass(h.sq);
    const b = (await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).body.attempt as string;
    await h.api('POST', '/api/v1/plan/credentials', { attempt: b, refresh_token: (await laptop()).refresh_token, client_id: 'oaiapp_test' });
    await planPass(h.sq);
    expect(h.sq.db.prepare('SELECT state FROM plan_attempts WHERE id = ?').get(a)).toMatchObject({ state: 'cancelled' });
    expect(h.sq.db.prepare('SELECT state FROM plan_attempts WHERE id = ?').get(b)).toMatchObject({ state: 'awaiting_confirm' });
  });

  it('QC-b2-rc2-19, rc2-21: a hand-off left by a crash, or a cancelled device sign-in\'s grant, is removed; the card stops saying "signing in"', async () => {
    await setup();
    // An import staged and then left (a crash between staging it and the attempt's change): the attempt still waits.
    const id = (await h.api('POST', '/api/v1/plan/sign-in', { on_my_computer: true })).body.attempt as string;
    const { saveIncoming } = await import('../src/plan/store.js');
    saveIncoming(h.sq, { kind: 'import', attempt: id, tokens: { refresh_token: 'rt_left_behind_000', client_id: 'oaiapp_test' } });
    expect((await view()).signing_in).toBe(true);
    h.sq.db.prepare('UPDATE plan_attempts SET expires_ms = ? WHERE id = ?').run(h.sq.now() - 1, id);
    await planPass(h.sq);
    expect(fs.existsSync(path.join(planDir(h.sq), `incoming-${id}.v1`))).toBe(false);
    expect((await view()).signing_in).toBe(false);
    // A device sign-in cancelled on the card: its grant file goes with it.
    await h.api('PUT', '/api/v1/plan', { route: 'codex', acknowledge_risk: true });
    const dev = (await h.api('POST', '/api/v1/plan/sign-in')).body.attempt as string;
    await planPass(h.sq);
    expect(fs.existsSync(path.join(planDir(h.sq), `device-${dev}.v1`))).toBe(true);
    expect((await h.api('POST', `/api/v1/plan/sign-in/${dev}/cancel`)).status).toBe(200);
    expect(fs.existsSync(path.join(planDir(h.sq), `device-${dev}.v1`))).toBe(false);
  });

  it('QC-b2-rc2-25: an account waiting for the owner is never hidden by a newer attempt', async () => {
    await setup();
    const now = h.sq.now();
    h.sq.db.prepare("INSERT INTO plan_attempts (id, route, state, account_label, created_ms, expires_ms) VALUES ('pla_aaaaaaaaaaaaaaaaaaaaaaaaaa', 'import', 'awaiting_confirm', 'owner@example.com', ?, ?)").run(now - 1000, now + 600_000);
    h.sq.db.prepare("INSERT INTO plan_attempts (id, route, state, error, created_ms, expires_ms) VALUES ('pla_bbbbbbbbbbbbbbbbbbbbbbbbbb', 'official', 'failed', 'cancelled', ?, ?)").run(now, now + 600_000);
    saveTokens(h.sq, { route: 'official', access_token: 'at_waiting_0000', refresh_token: 'rt_waiting_0000', id_token: null, expires_at_ms: now + 3600_000, earliest_refresh_ms: null, scopes: [], client_id: 'oaiapp_test', account_label: 'owner@example.com', account_id: null, account_sub: 'user-1', residency: null, confirm_attempt: 'pla_aaaaaaaaaaaaaaaaaaaaaaaaaa' });
    expect(await view()).toMatchObject({ signed_in: false, confirm: { attempt: 'pla_aaaaaaaaaaaaaaaaaaaaaaaaaa', account: 'owner@example.com' } });
  });

  it('QC-b2-rc-22: route 2 pins the signed-in user too; a refresh naming another user ends it', async () => {
    await setup();
    const d = await codexDeviceStart(h.sq);
    f.set({ deviceApproved: true });
    const t = (await codexDevicePoll(h.sq, d))!;
    expect(t.account_sub).toBe('user-1');
    f.set({ sub: 'user-2' });
    await expect(codex.refresh(h.sq, t)).rejects.toMatchObject({ state: 'sign_in_again' });
  });
});

describe('M: paying once, and the queue', () => {
  it('QC-b2-rc-8: after a restart an ask whose call was cut isn\'t sent again (it ends with the reason); asking again is', async () => {
    await setup([{ work_id: 'wrk_u', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_u']);
    const asked = (JSON.parse(getSetting(h.sq.db, PLAN.run)!) as { at: string }[])[0]!.at;
    h.clock.advance(1_000);
    h.sq.db.prepare("INSERT INTO plan_calls (id, work_id, task, attempt, route, model, state, prompt_sha256, ask_id, ask_at, started_at) VALUES ('pca_c', 'wrk_u', 'summarize', 1, 'official', 'gpt-test', 'calling', 'x', 'wrk_u', ?, ?)").run(asked, new Date(h.sq.now()).toISOString());
    await planPass(h.sq);
    expect(responses()).toBe(0);
    expect(runQueue(h.sq)).toEqual([]);
    expect(((await view()).outcomes as { id: string; text: string }[])[0]).toMatchObject({ id: 'wrk_u', text: expect.stringMatching(/may have used your plan/) });
    h.clock.advance(1_000);
    await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_u'] });
    await planPass(h.sq);
    expect(responses()).toBe(1);
  });

  it('QC-b2-rc-9: a gateway 502 on a model call may have used the plan: uncertain', async () => {
    await setup([{ work_id: 'wrk_g', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_g']);
    f.set({ responses: 'gateway_502' });
    await planPass(h.sq);
    expect(h.sq.db.prepare("SELECT state FROM plan_calls WHERE work_id = 'wrk_g'").get()).toEqual({ state: 'uncertain' });
    // The ask ends: it may have used the plan, so only a new ask sends it again.
    expect(runQueue(h.sq)).toEqual([]);
    expect(ended()[0]).toMatchObject({ id: 'wrk_g', status: 'not_done', text: expect.stringMatching(/may have used your plan/) });
  });

  it('QC-b2-rc-38, rc2-29: the plan never sets an item aside, so nothing waits on a set-aside the Bank refused', async () => {
    const bank = await setup([{ work_id: 'wrk_r', task: 'summarize' }], ['rejected', 'rejected', 'rejected']);
    await signInThroughCard();
    await ask(['wrk_r']);
    bank.state.holdFails = true;
    await planPass(h.sq);
    expect(responses()).toBe(3);
    expect(bank.calls.some((c) => c.name === 'tensorbank_hold_work')).toBe(false);
    expect(runQueue(h.sq)).toEqual([]);
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM plan_calls WHERE error IN ('set_aside', 'hold_pending')").get()).toEqual({ n: 0 });
  });

  it('QC-b2-rc-16: the plan\'s submit limits are the Bank\'s', async () => {
    const { LIMITS } = await bankModule('work.ts');
    expect(SUBMIT_LIMITS).toMatchObject({ titleMax: LIMITS.titleMax, summaryMax: LIMITS.summaryMax, quotesMax: LIMITS.quotesMax, quoteMax: LIMITS.quoteMax });
  });

  it('QC-b2-rc-25, rc-26, rc-40, rc2-22: a choice made under another sign-in is never read; discovery uses the token there is, never a refresh', async () => {
    await setup();
    // A choice and a list stored under another sign-in (another account, route or workspace): ignored, not reset.
    setSetting(h.sq.db, MODEL_KEYS.model, JSON.stringify({ key: 'another-signin', name: 'old-model' }));
    setSetting(h.sq.db, MODEL_KEYS.models, JSON.stringify({ key: 'another-signin', list: ['old-model'] }));
    await signInThroughCard();
    expect(await view()).toMatchObject({ models: ['gpt-test'], model: 'gpt-test', model_source: 'default' });
    // A model named by hand, then the list gone: found again without a refresh, the named model kept.
    await h.api('PUT', '/api/v1/plan', { model: 'gpt-test', model_key: (await view()).model_key });
    expect(effectiveModel(h.sq)).toMatchObject({ model: 'gpt-test', source: 'chosen' });
    setSetting(h.sq.db, MODEL_KEYS.models, 'null');
    setSetting(h.sq.db, PLAN.modelsTriedAt, '0');
    const calls = tokenCalls();
    await planPass(h.sq);
    expect(tokenCalls()).toBe(calls);
    expect((await view()).models).toEqual(['gpt-test']);
    // rc2-22: another route wanted, the same email label: the choice made on the old sign-in is not carried over.
    await h.api('PUT', '/api/v1/plan', { route: 'codex', acknowledge_risk: true });
    await planPass(h.sq);
    setSetting(h.sq.db, MODEL_KEYS.signin, JSON.stringify({ key: 'codex-signin', route: 'codex' }));
    expect(effectiveModel(h.sq)).toMatchObject({ model: 'gpt-6.2-sol', source: 'default' });
  });

  it('QC-b2-rc3-16, rc3-17: a model choice per sign-in, kept when another sign-in chooses; a change made for another sign-in is refused', async () => {
    await setup();
    await signInThroughCard();
    const k1 = (await view()).model_key as string;
    expect((await h.api('PUT', '/api/v1/plan', { model: 'gpt-a', model_key: k1 })).status).toBe(200);
    // Another sign-in (another account or workspace) chooses its own.
    setSetting(h.sq.db, MODEL_KEYS.signin, JSON.stringify({ key: 'another-signin', route: 'official' }));
    expect((await h.api('PUT', '/api/v1/plan', { model: 'gpt-b', model_key: k1 })).status).toBe(409);
    expect((await h.api('PUT', '/api/v1/plan', { model: 'gpt-b', model_key: 'another-signin' })).status).toBe(200);
    // Back to the first: its choice is still there.
    setSetting(h.sq.db, MODEL_KEYS.signin, JSON.stringify({ key: k1, route: 'official' }));
    expect(effectiveModel(h.sq)).toMatchObject({ model: 'gpt-a', source: 'chosen' });
  });

  it('QC-b2-rc3-6: a failure after the answer began may have used the plan: uncertain, and the ask ends', async () => {
    await setup([{ work_id: 'wrk_f', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_f']);
    f.set({ responses: 'fail_after_text' });
    await planPass(h.sq);
    expect(h.sq.db.prepare("SELECT state FROM plan_calls WHERE work_id = 'wrk_f'").get()).toEqual({ state: 'uncertain' });
    expect(runQueue(h.sq)).toEqual([]);
    setSetting(h.sq.db, PLAN.retryAt, '');
    await planPass(h.sq);
    expect(responses()).toBe(1);
  });

  it('QC-b2-rc3-21: with the token expired and no model list, an ask waiting lets the plan refresh and look again', async () => {
    await setup([{ work_id: 'wrk_m', task: 'summarize' }]);
    await signInThroughCard();
    setSetting(h.sq.db, MODEL_KEYS.models, 'null');
    setSetting(h.sq.db, PLAN.modelsTriedAt, '0');
    saveTokens(h.sq, { ...loadTokens(h.sq)!, expires_at_ms: h.sq.now() });
    // Nothing asked: no refresh for it (QC-b2-rc-40).
    const idle = tokenCalls();
    await planPass(h.sq);
    expect(tokenCalls()).toBe(idle);
    await ask(['wrk_m']);
    await planPass(h.sq);
    expect(tokenCalls()).toBe(idle + 1);
    expect((await view()).models).toEqual(['gpt-test']);
  });

  it('QC-b2-rc-27, rc-28: every waiting item is listed, oldest first; learn can be ticked', async () => {
    await setup(Array.from({ length: 15 }, (_, i) => ({ work_id: `wrk_p${String(i).padStart(2, '0')}`, task: 'summarize' })));
    await signInThroughCard();
    const pending = ((await view()).bank as { pending: { work_id: string }[] }).pending;
    expect(pending.length).toBe(15);
    expect(pending[0]!.work_id).toBe('wrk_p00');
    // One task list for the card, the PUT and the worker (rc-28, rc2-30): learn and doc-press included.
    expect((await view()).available_tasks).toEqual(expect.arrayContaining(['learn', 'doc-press']));
  });
});

describe('P and S: authority and what is kept', () => {
  it('QC-b2-rc-19: plan-only routing is admitted to history before the Bank changes', async () => {
    const bank = await setup();
    await signInThroughCard();
    const j = h.sq.journal as unknown as { append: (e: unknown) => void };
    const real = j.append.bind(j);
    j.append = () => {
      throw new Error('history unavailable');
    };
    try {
      expect((await h.api('POST', '/api/v1/plan/route-only', { task: 'digest' })).status).not.toBe(200);
    } finally {
      j.append = real;
    }
    expect(bank.routes.get('digest')).toBeUndefined();
  });

  it('QC-b2-rc-30, rc-42: a request id is kept as a digest; a key-shaped model name is refused and never listed', async () => {
    await setup([{ work_id: 'wrk_a', task: 'summarize' }]);
    await signInThroughCard();
    await ask(['wrk_a']);
    f.set({ requestIdHeader: 'req_opaque_value_123' });
    await planPass(h.sq);
    expect((h.sq.db.prepare("SELECT request_id FROM plan_calls WHERE work_id = 'wrk_a'").get() as { request_id: string }).request_id).toMatch(/^sha256:[0-9a-f]{24}$/);
    const r = await h.api('PUT', '/api/v1/plan', { model: `sk-proj-${'Q9w8E7r6'.repeat(4)}` });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toContain('Q9w8E7r6');
  });

  it('QC-b2-rc-32: the built-in assistant can\'t be given an outside endpoint', async () => {
    await setup();
    await signInThroughCard();
    const id = getSetting(h.sq.db, PLAN.principal)!;
    const r = await h.api('PATCH', `/api/v1/agents/${id}`, { reachability: ['a2a_push'], a2a_url: 'http://127.0.0.1:9/a2a' });
    expect(r.status).toBe(403);
  });

  it('QC-b2-rc-37: the cap never hides "sign in again" (signed out by ChatGPT, the cap reached)', async () => {
    await setup();
    await signInThroughCard();
    await h.api('PUT', '/api/v1/plan', { hourly_cap: 1 });
    clearTokens(h.sq);
    h.sq.db.prepare("INSERT INTO plan_calls (id, work_id, task, attempt, route, model, state, prompt_sha256, ask_id, ask_at, started_at) VALUES ('pca_1', 'wrk_x', 'summarize', 1, 'official', 'm', 'submitted', 'x', 'wrk_x', ?, ?)").run(new Date(h.sq.now()).toISOString(), new Date(h.sq.now()).toISOString());
    // As the worker records it (consult 4): signed out, the sign-in error kept.
    writeStatus(h.sq, { signin: 'no', signin_error: { state: 'sign_in_again', detail: '', at: new Date(h.sq.now()).toISOString() } });
    expect((await view()).state).toMatchObject({ state: 'sign_in_again' });
  });

  it('QC-b2-rc-29: a request with any forwarding header is never local', async () => {
    await setup();
    const host = new URL(h.sq.config.publicUrl).host;
    const req = (headers: Record<string, string>) => ({ get: (k: string) => (k.toLowerCase() === 'host' ? host : headers[k.toLowerCase()]), socket: { remoteAddress: '127.0.0.1' } }) as unknown as Request;
    expect(onLoopback(h.sq, req({}))).toBe(true);
    for (const k of ['x-forwarded-proto', 'x-forwarded-port', 'via']) expect(onLoopback(h.sq, req({ [k]: 'x' })), k).toBe(false);
  });

  it('QC-b2-rc-24, rc-43: the fake refuses a made-up device code, an expired access token and a bearer without its scheme', async () => {
    await setup();
    const x = await fetch(`${f.base}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: 'dcode_made_up', code_verifier: 'v', client_id: 'app_codex_test', redirect_uri: `${f.base}/deviceauth/callback` }) });
    expect(x.status).toBe(400);
    f.set({ expiresIn: -1 });
    await signInThroughCard().catch(() => undefined);
    const t = loadTokens(h.sq);
    if (t) await expect(official.models(h.sq, t)).rejects.toMatchObject({ state: 'sign_in_again' });
    f.set({ expiresIn: 3600 });
    const ok = await (await import('../src/plan/route.js')).planHttp(h.sq, `${f.base}/v1/models`, { headers: { authorization: 'at_without_scheme' } });
    expect(ok.status).toBe(401);
  });
});
