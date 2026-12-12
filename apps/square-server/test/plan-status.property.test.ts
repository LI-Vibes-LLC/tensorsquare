import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setSetting } from '../src/db.js';
import { blocker, planPass, PLAN } from '../src/plan/worker.js';
import { harness, type Harness } from './helpers.js';
import { fakeBank } from './plan/fake-bank.js';
import { fakeOpenAI, planEnv, type FakeOpenAI, type ResponsesMode } from './plan/fake-openai.js';

// B2 consult 3, class U: the card's state and the worker's reason to stop are one function (blocker). Random
// sequences of a usage limit with its wait, the wait passing, a refused model, another model, the cap reached and
// cleared, a call that works, sign-out and sign-in. After every step: the reason the card shows is the reason the next
// pass stops on (both none when it runs), and a reason the owner has just cleared is never shown.

let h: Harness;
let f: FakeOpenAI;
afterEach(async () => {
  await h?.close();
  await f?.close();
});

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The reasons a pass stops on before it takes anything (the rest are its own: paused, nothing to do, an error). */
const BLOCKERS = ['signed_out', 'confirm', 'no_model', 'cap', 'model_refused', 'usage_limit', 'unavailable', 'blocked', 'route_closed', 'not_eligible', 'not_enabled', 'failed', 'sign_in_again', 'cancelled'];

describe('U: one reason to stop, the same on the card and in the worker (consult 3, class U)', () => {
  for (const seed of [3, 19, 31, 47, 59]) {
    it(`sequence ${seed}`, async () => {
      f = await fakeOpenAI();
      h = await harness({ env: planEnv(f.base) });
      const bank = fakeBank([]);
      (h.sq as unknown as { bank: unknown }).bank = bank;
      const r = rng(seed);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
      const view = async () => (await h.api('GET', '/api/v1/plan')).body as { signed_in: boolean; model_key: string | null; state: { state: string } };
      const signIn = async () => {
        const s = await h.api('POST', '/api/v1/plan/sign-in');
        if (!s.body.url) return;
        const url = new URL(s.body.url as string);
        const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
        const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
        await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`);
        await planPass(h.sq);
      };
      await signIn();
      let n = 0;
      const ask = async () => {
        const id = `wrk_s${n++}`;
        bank.queue.push({ work_id: id, task: 'summarize' });
        await h.api('POST', '/api/v1/plan/run', { work_ids: [id] });
      };
      const log: string[] = [];
      let cleared: string | null = null;
      for (let step = 0; step < 18; step++) {
        const op = pick(['usage', 'unwait', 'refuse', 'model-ok', 'cap', 'uncap', 'works', 'signout', 'signin', 'ask', 'ask'] as const);
        log.push(op);
        const v0 = await view();
        cleared = null;
        if (op === 'usage') (f.set({ responses: 'usage_limit' as ResponsesMode, retryAfter: '600' }), await ask());
        else if (op === 'unwait') (setSetting(h.sq.db, PLAN.retryAt, String(h.sq.now() - 1)), (cleared = 'usage_limit'));
        else if (op === 'refuse') (f.set({ offered: ['gpt-test'] }), v0.signed_in && (await h.api('PUT', '/api/v1/plan', { model: 'gpt-typo', model_key: v0.model_key })), await ask());
        else if (op === 'model-ok') (f.set({ offered: null }), v0.signed_in && (await h.api('PUT', '/api/v1/plan', { model: null, model_key: v0.model_key })), (cleared = v0.signed_in ? 'model_refused' : null));
        else if (op === 'cap') await h.api('PUT', '/api/v1/plan', { hourly_cap: 1 });
        else if (op === 'uncap') (await h.api('PUT', '/api/v1/plan', { hourly_cap: 300 }), (cleared = 'cap'));
        else if (op === 'works') (f.set({ responses: 'ok' as ResponsesMode, retryAfter: '' }), await ask());
        else if (op === 'signout') (await h.api('POST', '/api/v1/plan/sign-out'), await planPass(h.sq));
        else if (op === 'signin') await signIn();
        else await ask();
        // A reason the owner has just cleared is never shown (read at once, before any pass can meet it again).
        if (cleared) expect((await view()).state.state, `seed ${seed}, step ${step}, ops ${log.join(' ')}: ${cleared} was cleared`).not.toBe(cleared);
        // A pass settles what the step started (a sign-out, an adoption); then the card, then the next pass's reason.
        await planPass(h.sq);
        const v = await view();
        const ctx = `seed ${seed}, step ${step}, ops ${log.join(' ')}`;
        expect(v.state.state === 'ok' ? null : v.state.state, ctx).toBe(blocker(h.sq)?.state ?? null);
        const pass = await planPass(h.sq);
        const shown = v.state.state === 'ok' ? null : v.state.state;
        if (shown) expect(pass.why, `${ctx}: the card said ${shown}`).toBe(shown);
        if (pass.why && BLOCKERS.includes(pass.why)) expect(shown, `${ctx}: the pass stopped on ${pass.why}`).toBe(pass.why);
      }
    }, 120_000);
  }

  it('the card renders every ended ask the server keeps (one length, a pager), and no copied precedence list is left (source scans)', () => {
    const card = fs.readFileSync(path.resolve(import.meta.dirname, '../../web/src/screens/PlanCard.tsx'), 'utf8');
    expect(card).not.toMatch(/outcomes\.slice\(0, \d+\)/);
    expect(card).toMatch(/v\.outcomes\.slice\(dAt \* 10, dAt \* 10 \+ 10\)/);
    const routes = fs.readFileSync(path.resolve(import.meta.dirname, '../src/plan/routes.ts'), 'utf8');
    expect(routes).not.toContain('ACTIONABLE');
    expect(routes).toMatch(/const b = blocker\(sq\)/);
    const worker = fs.readFileSync(path.resolve(import.meta.dirname, '../src/plan/worker.ts'), 'utf8');
    expect(worker).toMatch(/const b = blocker\(sq\);\s*if \(b\) return \{ \.\.\.report, why: b\.state \}/);
  });
});
