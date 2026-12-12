import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PLAN_REASONS } from '@tensorsquare/contracts';
import { codex, codexDevicePoll, codexDeviceStart } from '../src/plan/codex.js';
import { getSetting, setSetting } from '../src/db.js';
import { official } from '../src/plan/official.js';
import { completedText, PlanError } from '../src/plan/route.js';
import { writeStatus } from '../src/plan/status.js';
import { loadTokens, saveTokens } from '../src/plan/tokens.js';
import { planPass, PLAN } from '../src/plan/worker.js';
import { harness, type Harness } from './helpers.js';
import { fakeBank, type FakeItem } from './plan/fake-bank.js';
import { fakeOpenAI, planEnv, type FakeOpenAI } from './plan/fake-openai.js';

// Round b2-rc5, the closing pass (b2-close): rc5-5 (a refresh OpenAI refuses outright is a terminal sign-in state, never
// repeated), rc5-21 (an account that can't use its plan isn't called again a day later), rc5-1 (no promise that nothing
// moves to a paid key unless proven over every pending item and every ask), rc5-2 (a TensorBank answer missing a field is
// unknown), and the small minors rc5-6, rc5-7, rc5-9.

let h: Harness;
let f: FakeOpenAI;
const realRefresh = official.refresh;
afterEach(async () => {
  official.refresh = realRefresh;
  await h?.close();
  await f?.close();
});

async function setup(queue: FakeItem[] = [], o: Parameters<typeof fakeBank>[2] = {}) {
  f = await fakeOpenAI();
  h = await harness({ env: planEnv(f.base) });
  const bank = fakeBank(queue, [], o);
  (h.sq as unknown as { bank: unknown }).bank = bank;
  return bank;
}
async function signIn() {
  const s = await h.api('POST', '/api/v1/plan/sign-in');
  const url = new URL(s.body.url as string);
  const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
  const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
  await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`);
  await planPass(h.sq);
}
const view = async () => (await h.api('GET', '/api/v1/plan')).body as { signed_in: boolean; account: string | null; state: { state: string }; retry_at: string | null; sign_out_result: unknown; bank: { limits: string; paid: string; overlap: string[]; plan_only: string[]; window_full: boolean } | null };
const responses = () => f.requests.filter((r) => r.path === '/v1/responses').length;

describe('b2-close: terminal refusals (rc5-5, rc5-21)', () => {
  it('rc5-5: a refresh OpenAI refuses as unsupported signs out with its reason, and is never sent again', async () => {
    await setup([{ work_id: 'wrk_a', task: 'summarize' }]);
    await signIn();
    await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_a'] });
    saveTokens(h.sq, { ...loadTokens(h.sq)!, expires_at_ms: h.sq.now() });
    let refreshes = 0;
    official.refresh = async () => {
      refreshes++;
      throw new PlanError('unsupported', 'OpenAI refused the request.', 400, 'invalid_request', null, false, null);
    };
    await planPass(h.sq);
    const v = await view();
    expect(v.signed_in).toBe(false);
    expect(v.state.state).toBe('renew_refused');
    for (let i = 0; i < 3; i++) await planPass(h.sq);
    expect(refreshes).toBe(1);
  });

  it('rc5-21: a call refused because the account can\'t use its plan signs out with the reason; nothing is called again after the wait', async () => {
    await setup([{ work_id: 'wrk_a', task: 'summarize' }, { work_id: 'wrk_b', task: 'summarize' }]);
    await signIn();
    await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_a', 'wrk_b'] });
    f.set({ responses: 'not_eligible' });
    await planPass(h.sq);
    expect(responses()).toBe(1);
    expect(await view()).toMatchObject({ signed_in: false, state: { state: 'not_eligible' } });
    // A day on (the wait gone): still signed out, nothing sent.
    setSetting(h.sq.db, PLAN.retryAt, '');
    for (let i = 0; i < 2; i++) await planPass(h.sq);
    expect(responses()).toBe(1);
  });
});

describe('b2-close2: "nothing moves to a paid key" only when OpenRouter is known off (rc6 triage)', () => {
  // TensorBank can’t prove more (its list is its 200 newest; another agent may pay with its own key): the per-task
  // proof is gone, and the card promises only when OpenRouter is off.
  const item = (id: string, task: string, status: FakeItem['status'] = 'pending'): FakeItem => ({ work_id: id, task, status });
  it('OpenRouter on: no per-task proof is offered, however clean the list looks', async () => {
    await setup([item('wrk_q', 'answer')], { openRouter: { enabled: true, has_key: true } });
    await signIn();
    await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_q'] });
    const b = (await view()).bank as unknown as Record<string, unknown>;
    expect(b).toMatchObject({ paid: 'on', overlap: [], window_full: false });
    expect('no_paid' in b).toBe(false);
  });
  it('OpenRouter off: paid off, whatever the list', async () => {
    await setup([item('wrk_q', 'answer'), ...Array.from({ length: 199 }, (_, i) => item(`wrk_d${i}`, 'digest', 'done'))], { openRouter: { enabled: false, has_key: false } });
    await signIn();
    await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_elsewhere'] });
    expect((await view()).bank).toMatchObject({ paid: 'off', window_full: true });
  });
  it('the card makes the promise only on paid off; otherwise the paid warning', () => {
    const card = fs.readFileSync(path.resolve(import.meta.dirname, '../../web/src/screens/PlanCard.tsx'), 'utf8');
    const line = card.slice(card.indexOf('function stateLine('), card.indexOf('\n}\n', card.indexOf('function stateLine(')));
    expect(line).not.toContain('no_paid');
    expect(line).toContain("v.bank?.paid === 'off' ? ' Nothing moves to a paid key.' : ' OpenRouter (paid) may do some of the waiting work meanwhile, at your cost.'");
    expect(line.match(/Nothing moves to a paid key/g)).toHaveLength(1);
  });
});

describe('b2-close: a TensorBank answer missing a field is unknown (rc5-2)', () => {
  it('no read_limits: limits unknown, and "Only my plan" refused', async () => {
    const bank = await setup([{ work_id: 'wrk_d', task: 'digest' }], { openRouter: { enabled: true, has_key: true } });
    await signIn();
    bank.state.omit.add('read_limits');
    expect((await view()).bank).toMatchObject({ limits: 'unknown', overlap: ['digest'] });
    expect((await h.api('POST', '/api/v1/plan/route-only', { task: 'digest' })).status).toBe(409);
  });
  it('no has_key: paid unknown, the warning stays', async () => {
    const bank = await setup([{ work_id: 'wrk_d', task: 'answer' }], { openRouter: { enabled: true, has_key: true } });
    await signIn();
    bank.state.omit.add('has_key');
    expect((await view()).bank).toMatchObject({ paid: 'unknown', overlap: ['answer'] });
  });
  it('a connections answer with no body: the card still answers, limits unknown', async () => {
    const bank = await setup([{ work_id: 'wrk_d', task: 'digest' }], { openRouter: { enabled: true, has_key: true } });
    await signIn();
    bank.state.omit.add('connections');
    const r = await h.api('GET', '/api/v1/plan');
    expect(r.status).toBe(200);
    expect((r.body as { bank: { limits: string } }).bank.limits).toBe('unknown');
  });
  it('a work answer with no item list: nothing shown, so no promise either', async () => {
    const bank = await setup([{ work_id: 'wrk_q', task: 'answer' }], { openRouter: { enabled: false, has_key: false } });
    await signIn();
    bank.state.omit.add('items');
    expect((await view()).bank).toBeNull();
  });
  it('an OpenRouter answer with no task list, or tasks without their field: every pending task may be paid', async () => {
    const bank = await setup([{ work_id: 'wrk_q', task: 'answer' }], { openRouter: { enabled: true, has_key: true } });
    await signIn();
    await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_q'] });
    expect((await view()).bank).toMatchObject({ overlap: [] });
    for (const k of ['or_tasks', 'effective']) {
      bank.state.omit.clear();
      bank.state.omit.add(k);
      expect((await view()).bank, k).toMatchObject({ paid: 'on', overlap: ['answer'] });
    }
  });
  it('routes without their workers: the card answers, nothing claimed the plan’s alone', async () => {
    const bank = await setup([{ work_id: 'wrk_d', task: 'digest' }], { openRouter: { enabled: true, has_key: true } });
    await signIn();
    bank.routes.set('digest', [getSetting(h.sq.db, PLAN.principal)!]);
    expect((await view()).bank?.plan_only).toEqual(['digest']);
    bank.state.omit.add('route');
    const r = await h.api('GET', '/api/v1/plan');
    expect(r.status).toBe(200);
    expect((r.body as { bank: { plan_only: string[]; overlap: string[] } }).bank).toMatchObject({ plan_only: [], overlap: ['digest'] });
  });
  it('a routing write TensorBank answered but didn\'t keep: "Only my plan" reports the conflict, never success', async () => {
    const bank = await setup([{ work_id: 'wrk_d', task: 'digest' }], { openRouter: { enabled: true, has_key: true } });
    await signIn();
    bank.state.ignorePut = true;
    expect((await h.api('POST', '/api/v1/plan/route-only', { task: 'digest' })).status).toBe(409);
  });
});

describe('b2-close: small minors', () => {
  it('rc5-6: a sign-in the owner cancelled at OpenAI shows "cancelled", not just "not signed in"', async () => {
    await setup();
    const s = await h.api('POST', '/api/v1/plan/sign-in');
    await fetch(`${h.base}/auth/callback?error=access_denied&state=${s.body.attempt}`);
    expect((await view()).state.state).toBe('cancelled');
  });
  it('rc5-7: a sign-in error is dropped when the owner chooses another route', async () => {
    await setup();
    writeStatus(h.sq, { signin: 'no', signin_error: { state: 'not_enabled', detail: '', at: new Date(h.sq.now()).toISOString() } });
    expect((await view()).state.state).toBe('not_enabled');
    await h.api('PUT', '/api/v1/plan', { route: 'codex', acknowledge_risk: true });
    await planPass(h.sq);
    expect((await view()).state.state).toBe('signed_out');
  });
  it('rc5-9: the account shown is the one the worker last published', async () => {
    await setup();
    await signIn();
    writeStatus(h.sq, { account: 'renamed@example.com' });
    expect(getSetting(h.sq.db, PLAN.account)).toBe('owner@example.com');
    expect((await view()).account).toBe('renamed@example.com');
  });
});

describe('b2-close: any output means the model ran (rc5-14)', () => {
  const sse = (...events: object[]) => events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\n';
  it('a refusal or tool-call delta, or output carried in the failure itself, counts as begun; bookkeeping events don’t', () => {
    const fail = { type: 'response.failed', response: { error: { code: 'server_error' } } };
    for (const t of ['response.refusal.delta', 'response.function_call_arguments.delta', 'response.audio.delta']) expect(completedText(sse({ type: 'response.created' }, { type: t, delta: 'x' }, fail)).began, t).toBe(true);
    expect(completedText(sse({ type: 'response.failed', response: { output: [{ type: 'message' }], error: { code: 'server_error' } } })).began).toBe(true);
    expect(completedText(sse({ type: 'response.created' }, { type: 'response.in_progress' }, { type: 'response.queued' }, fail)).began).toBe(false);
  });
});

describe('b2-close2: rc6-9 and the small minors', () => {
  it('rc6-9: a sign-in ended for good shows no "tries again"', async () => {
    await setup([{ work_id: 'wrk_a', task: 'summarize' }]);
    await signIn();
    await h.api('POST', '/api/v1/plan/run', { work_ids: ['wrk_a'] });
    f.set({ responses: 'not_eligible' });
    await planPass(h.sq);
    expect(await view()).toMatchObject({ signed_in: false, state: { state: 'not_eligible' }, retry_at: null });
  });
  it('rc6-13: a sign-in cancelled on the card shows "cancelled"', async () => {
    await setup();
    const s = await h.api('POST', '/api/v1/plan/sign-in');
    expect((await h.api('POST', `/api/v1/plan/sign-in/${s.body.attempt}/cancel`)).status).toBe(200);
    expect((await view()).state.state).toBe('cancelled');
  });
  it('rc6-15: an owner sign-out’s result goes when the plan is signed in again', async () => {
    await setup();
    await signIn();
    await h.api('POST', '/api/v1/plan/sign-out');
    await planPass(h.sq);
    expect((await view()).sign_out_result).not.toBeNull();
    await signIn();
    expect((await view()).sign_out_result).toBeNull();
  });
  it('rc6-17: a renewed sign-in’s account label is the one remembered', async () => {
    await setup();
    await signIn();
    saveTokens(h.sq, { ...loadTokens(h.sq)!, account_label: 'renamed@example.com' });
    await planPass(h.sq);
    expect(getSetting(h.sq.db, PLAN.account)).toBe('renamed@example.com');
  });
  it('rc6-2: a pending item without its time doesn’t break the card', async () => {
    const bank = await setup([{ work_id: 'wrk_a', task: 'summarize' }, { work_id: 'wrk_b', task: 'summarize' }]);
    await signIn();
    bank.state.omit.add('created_at');
    expect((await h.api('GET', '/api/v1/plan')).status).toBe(200);
  });
  it('rc6-11: a stream error event carries its code at the top level', () => {
    expect(completedText(`data: ${JSON.stringify({ type: 'error', code: 'usage_limit_reached', message: 'x' })}\n\n`).failed).toBe('usage_limit_reached');
  });
  it('rc6-4: the Codex route’s 403 for an account that can’t use its plan is "not eligible", not a closed route', async () => {
    await setup();
    const d = await codexDeviceStart(h.sq);
    f.set({ deviceApproved: true });
    const t = (await codexDevicePoll(h.sq, d))!;
    f.set({ responses: 'not_eligible' });
    await expect(codex.respond(h.sq, t, { model: 'gpt-5-codex', instructions: 'x', input: 'y' })).rejects.toMatchObject({ state: 'not_eligible' });
  });
});

describe('b4-qc: the rests of rc7-1 and rc7-3', () => {
  it('QC-b4-1, QC-b4-rc-22, rc-24 (class U): no reason sentence speaks about an ask; the outcome list does', () => {
    // An ask may wait, end or never have started whatever the plan's reason: only its own outcome line says which.
    for (const [s, r] of Object.entries(PLAN_REASONS)) {
      expect(r.text, s).not.toMatch(/what you asked|asked for|ask(s|ed)?|listed below|how it ended|tries again|one item/i);
    }
  });
  it('QC-b4-2: a paid-worker row with a blank task name may be any task’s', async () => {
    const bank = await setup([{ work_id: 'wrk_q', task: 'answer' }], { openRouter: { enabled: true, has_key: true } });
    await signIn();
    bank.state.omit.add('row_task_blank');
    expect((await view()).bank).toMatchObject({ paid: 'on', overlap: ['answer'] });
  });
});

describe('b2-close3: the closing pass of round b2-rc7', () => {
  it('rc7-1: a paid-worker row without its task counts as open for every task, so the Paid warning shows', async () => {
    const bank = await setup([{ work_id: 'wrk_q', task: 'answer' }], { openRouter: { enabled: true, has_key: true } });
    await signIn();
    expect((await view()).bank).toMatchObject({ overlap: [] });
    bank.state.omit.add('row_task');
    expect((await view()).bank).toMatchObject({ paid: 'on', overlap: ['answer'] });
  });
  it('rc7-3: the card says when plan calls resume, never "tries again" beside an ask that ended', () => {
    const card = fs.readFileSync(path.resolve(import.meta.dirname, '../../web/src/screens/PlanCard.tsx'), 'utf8');
    expect(card).not.toContain('Tries again');
    expect(card).toContain('Plan calls resume <Time value={v.retry_at} />.');
  });
});
