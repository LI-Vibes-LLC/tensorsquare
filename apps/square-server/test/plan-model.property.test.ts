import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setSetting } from '../src/db.js';
import { CODEX_DEFAULT_MODEL, currentSignin, effectiveModel, MODEL_KEYS } from '../src/plan/store.js';
import { clearTokens } from '../src/plan/tokens.js';
import { planAfterRestore, planPass, PLAN } from '../src/plan/worker.js';
import { harness, type Harness } from './helpers.js';
import { fakeBank } from './plan/fake-bank.js';
import { fakeOpenAI, planEnv, type FakeOpenAI } from './plan/fake-openai.js';

// B2 consult U: the model as random sequences of sign-ins (two routes, two people), discoveries (none, one, three,
// failing), the owner naming or clearing a model, another route chosen, sign-out and restore. After every step the card
// and the worker agree (one function), a choice made under another sign-in is never the one in use, and a signed-in
// owner can always set one.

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

describe('U: one model answer, tied to the sign-in (consult U §3)', () => {
  for (const seed of [5, 17, 29]) {
    it(`sequence ${seed}`, async () => {
      f = await fakeOpenAI();
      h = await harness({ env: planEnv(f.base) });
      const bank = fakeBank([]);
      (h.sq as unknown as { bank: unknown }).bank = bank;
      const r = rng(seed);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
      const view = async () => (await h.api('GET', '/api/v1/plan')).body as Record<string, unknown>;
      // What the owner chose, per sign-in key (null: cleared).
      const chosen = new Map<string, string | null>();
      let n = 0;
      const log: string[] = [];
      const official = async () => {
        await h.api('PUT', '/api/v1/plan', { route: 'official' });
        await planPass(h.sq);
        f.set({ sub: pick(['user-1', 'user-2']) });
        const s = await h.api('POST', '/api/v1/plan/sign-in');
        const url = new URL(s.body.url as string);
        const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
        const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
        await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`);
        await planPass(h.sq);
      };
      const codex = async () => {
        await h.api('PUT', '/api/v1/plan', { route: 'codex', acknowledge_risk: true });
        await planPass(h.sq);
        f.set({ sub: pick(['user-1', 'user-2']), deviceApproved: false });
        await h.api('POST', '/api/v1/plan/sign-in');
        await planPass(h.sq);
        f.set({ deviceApproved: true });
        h.clock.advance(2_100);
        await planPass(h.sq);
        await planPass(h.sq);
      };
      for (let step = 0; step < 14; step++) {
        const op = pick(['official', 'codex', 'discover', 'name', 'name', 'clear', 'signout', 'restore'] as const);
        log.push(op);
        const ctx = `seed ${seed}, step ${step}, ops ${log.join(' ')}`;
        if (op === 'official') await official();
        else if (op === 'codex') await codex();
        else if (op === 'discover') {
          f.set({ listed: pick([[], ['gpt-a'], ['gpt-a', 'gpt-b', 'gpt-c']]) });
          setSetting(h.sq.db, MODEL_KEYS.models, 'null');
          setSetting(h.sq.db, PLAN.modelsTriedAt, '0');
          await planPass(h.sq);
        } else if (op === 'name' || op === 'clear') {
          const before = await view();
          const name = op === 'name' ? pick(['gpt-a', 'gpt-test', 'gpt-typed-by-hand']) : null;
          const res = await h.api('PUT', '/api/v1/plan', { model: name, model_key: before.model_key });
          // A signed-in owner can always set or clear one, on either route, whatever was discovered.
          if (before.signed_in) {
            expect(res.status, ctx).toBe(200);
            chosen.set(currentSignin(h.sq)!.key, name);
          } else expect(res.status, ctx).toBe(409);
        } else if (op === 'signout') {
          await h.api('POST', '/api/v1/plan/sign-out');
          await planPass(h.sq);
        } else {
          clearTokens(h.sq);
          planAfterRestore(h.sq);
        }
        const v = await view();
        if (!v.signed_in) {
          expect(v.model, ctx).toBeNull();
          continue;
        }
        const em = effectiveModel(h.sq);
        const key = currentSignin(h.sq)!.key;
        // The card shows exactly the worker's answer.
        expect({ model: v.model, source: v.model_source, models: v.models }, ctx).toEqual({ model: em.model, source: em.source, models: em.choices });
        // A choice is the one in use only under the sign-in it was made for.
        const mine = chosen.get(key);
        if (mine) expect({ model: em.model, source: em.source }, ctx).toEqual({ model: mine, source: 'chosen' });
        else expect(em.source, ctx).not.toBe('chosen');
        if (currentSignin(h.sq)!.route === 'codex' && !mine) expect(em.model, ctx).toBe(CODEX_DEFAULT_MODEL);
        // And it is what the worker sends.
        if (em.model) {
          const id = `wrk_m${n++}`;
          bank.queue.push({ work_id: id, task: 'summarize' });
          setSetting(h.sq.db, PLAN.retryAt, '');
          await h.api('POST', '/api/v1/plan/run', { work_ids: [id] });
          const asked = f.modelsAsked().length;
          await planPass(h.sq);
          if (f.modelsAsked().length > asked) expect(f.modelsAsked().at(-1), ctx).toBe(em.model);
        }
      }
    }, 120_000);
  }

  it('the card renders one model control, always, and its pager stays inside the list (source scan)', () => {
    const card = fs.readFileSync(path.resolve(import.meta.dirname, '../../web/src/screens/PlanCard.tsx'), 'utf8');
    expect(card.match(/<ModelControl /g)).toHaveLength(1);
    const signedIn = card.slice(card.indexOf('function SignedIn('));
    expect(signedIn).toContain('<ModelControl v={v} put={put} busy={busy} />');
    expect(signedIn.slice(0, signedIn.indexOf('<ModelControl'))).not.toMatch(/\? \(\s*<ModelControl|&& <ModelControl/);
    expect(card).not.toMatch(/<select[^>]*model/i);
    expect(card).toContain('Math.min(page, pages - 1)');
    // The background switch only where the server offers it.
    expect(card).toMatch(/v\.background_offered \?/);
  });
});
